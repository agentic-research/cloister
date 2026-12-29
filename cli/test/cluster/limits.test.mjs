// SPDX-License-Identifier: AGPL-3.0-or-later
//
// ADR-0088: a bundle's CPU and memory limits are declared once, read as one
// exact number, and every placement applies that number: Kubernetes and
// Knative as declared, compose as a CFS quota and a byte count, a microVM
// through the launch plan.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { parseAllDocuments, parse as parseYaml } from "yaml";

import { checkableBundle, parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { clusterToToml } from "../../lib/cluster/cluster-to-toml.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { knativeWorkload, kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { CPU_PERIOD_US, LIMIT_FIELDS, limitUnit, limitValue, readQuantity } from "../../lib/cluster/limits.mjs";
import { loadClusterSchema } from "../../lib/cluster/cluster-schema.mjs";
import { buildLaunchPlan, planLimits } from "../../commands/runtime-plan.mjs";
import { tableAdmits } from "../fixtures/platform-admits-table.mjs";

const toml = ({ limits = "", mode = "process", runs = "", placements = "" } = {}) => `
[metadata]
name = "limits-fixture"
version = "0.0.1"

[[bundles]]
name = "tool"
kind = "external"
tier = "cluster"

[bundles.external]
image = "tool:1"
entryPoint = "/usr/bin/tool"
executionMode = "${mode}"
${mode === "process" ? 'executionModeRationale = "a fixture"' : ""}
${runs ? `runs = "${runs}"` : ""}
${limits ? `\n[bundles.external.limits]\n${limits}\n` : ""}
${runs === "job" ? "" : PORT}
${placements}
`;

// A job runs to completion, so it exposes no port.
const PORT = `
[[bundles.ports]]
name = "http"
port = 8080
appProtocol = "art.http"
expose = "cluster"
`;

const exact = (text) => {
  const read = readQuantity(text);
  assert.ok(read.value, `${text}: ${read.refused}`);
  return read.value;
};

// ── One exact number ─────────────────────────────────────────────────────

const sameQuantity = (a, b) => a.num * b.den === b.num * a.den;

test("two texts that name the same number are the same value", () => {
  for (const [a, b] of [
    ["0.5", "500m"], ["1Gi", "1073741824"], ["1.5Gi", "1536Mi"], ["1e3", "1k"], ["1E", "1e18"],
    [".5", "0.5"], ["5.", "5"], ["+1", "1"], ["1E3", "1000"], ["2e-3", "2m"], ["1M", "1000000"],
    // Every suffix, at its own power.
    ["1Ki", "1024"], ["1Mi", "1048576"], ["1Ti", "1099511627776"], ["1Pi", "1125899906842624"],
    ["1Ei", "1152921504606846976"], ["1k", "1000"], ["1G", "1e9"], ["1T", "1e12"], ["1P", "1e15"],
    // Zero is zero whatever its exponent, so it is refused as zero, not as too large.
    ["0e999999999", "0"],
  ]) {
    assert.ok(sameQuantity(exact(a), exact(b)), `${a} = ${b}`);
  }
  assert.ok(!sameQuantity(exact("512M"), exact("512Mi")), "M is 10^6 and Mi 2^20");
  assert.ok(!sameQuantity(exact("1m"), exact("1M")));
});

test("a limit is read in the unit every placement applies it in", () => {
  const amounts = [
    ["cpu", "500m", 500n], ["cpu", "2", 2000n], ["cpu", "0.001", 1n], ["cpu", "1.5", 1500n], ["cpu", "1e-3", 1n],
    ["memory", "512Mi", 536870912n], ["memory", "1G", 1000000000n], ["memory", "1e3", 1000n], ["memory", "1500m", undefined],
  ];
  for (const [field, text, amount] of amounts) {
    assert.equal(limitValue(field, text).amount, amount, `${field} ${text}`);
  }
});

test("every limit BundleLimits declares is one cloister reads, in a unit, and no other", async () => {
  // A field added to the schema and not here would be declarable, applied by
  // no placement and compared by nothing; one here and not there, never set.
  const { BundleLimitsSchema } = await loadClusterSchema();
  assert.deepEqual(Object.keys(BundleLimitsSchema.parse({})).sort(), [...LIMIT_FIELDS].sort());
  assert.deepEqual(LIMIT_FIELDS.map(limitUnit), ["millicores", "bytes"]);
  assert.throws(() => limitValue("gpu", "1"), /no limit is named "gpu": the limits are cpu and memory/);
});

test("a value that is not one exact limit is refused, and why is said", () => {
  const refused = [
    ["cpu", "", /is not a quantity in the grammar Kubernetes publishes/],
    ["cpu", "1.5.5", /is not a quantity in the grammar Kubernetes publishes/],
    ["cpu", " 1", /is not a quantity in the grammar Kubernetes publishes/],
    ["memory", "512MB", /is not a quantity in the grammar Kubernetes publishes/],
    ["memory", "1mi", /is not a quantity in the grammar Kubernetes publishes/],
    // Not in the grammar Kubernetes' API document publishes for a Quantity.
    ["cpu", "1u", /is not a quantity in the grammar Kubernetes publishes/],
    ["cpu", "1n", /is not a quantity in the grammar Kubernetes publishes/],
    ["memory", "1e1.5", /with a whole exponent if any/],
    ["cpu", "0", /is not more than zero/],
    ["cpu", "-1", /is not more than zero/],
    ["memory", "-0", /is not more than zero/],
    ["cpu", "0e999999999", /is not more than zero/],
    ["cpu", "0.0001", /more than three decimal places, which Kubernetes rounds up/],
    ["cpu", "1e-4", /more than three decimal places/],
    ["memory", "0.5", /not a whole number of bytes/],
    ["memory", "100m", /not a whole number of bytes/],
    ["memory", "9223372036854775808", /more than 2\^63-1, which Kubernetes caps/],
    ["memory", "8Ei", /more than 2\^63-1/],
    ["cpu", "1e20", /more than 2\^63-1 in magnitude/],
    // Refused before a power of ten is built: neither is computed.
    ["memory", "1e999999999", /more than 2\^63-1 in magnitude/],
    ["cpu", "1e-999999999", /more than three decimal places/],
  ];
  for (const [field, text, pattern] of refused) {
    const value = limitValue(field, text);
    assert.equal(value.amount, undefined, `${field} ${JSON.stringify(text)} has no amount`);
    assert.match(value.refused, pattern, `${field} ${JSON.stringify(text)}`);
  }
  // The largest a Kubernetes quantity holds is a limit.
  assert.equal(limitValue("memory", "9223372036854775807").amount, 2n ** 63n - 1n);
});

// ── Declared once, in cluster.toml ───────────────────────────────────────

test("cluster.toml is refused for a limit that is not exact, naming the bundle and the field", async () => {
  await assert.rejects(
    parseTomlToCluster(toml({ limits: 'cpu = "0.0001"' })),
    /bundle "tool" \[bundles\.external\.limits\] cpu "0\.0001" has more than three decimal places.*\(ADR-0088 §2\)/,
  );
  await assert.rejects(
    parseTomlToCluster(toml({ limits: 'memory = "0.5"' })),
    /bundle "tool" \[bundles\.external\.limits\] memory "0\.5" is not a whole number of bytes/,
  );
  // Kubernetes reads a bare number, so this is likely: the fix is said.
  await assert.rejects(
    parseTomlToCluster(toml({ limits: "cpu = 2" })),
    /bundle "tool" \[bundles\.external\.limits\] cpu must be a string: quote it, as cpu = "2"/,
  );
  await assert.rejects(
    parseTomlToCluster(toml({ limits: 'cpus = "2"' })),
    /cluster\.toml declares "bundles\[\d+\]\.external\.limits\.cpus", which the cluster\.toml schema does not define/,
  );
  for (const written of ['"2"', "1979-05-27"]) {
    const notATable = toml().replace('executionMode = "process"', () => `executionMode = "process"\nlimits = ${written}`);
    await assert.rejects(parseTomlToCluster(notATable), /\[bundles\.external\] limits must be a table/, written);
  }
});

test("the round trip keeps limits as written, and writes nothing for none", async () => {
  const declared = await parseTomlToCluster(toml({ limits: 'cpu = "500m"\nmemory = "512Mi"' }));
  assert.deepEqual(declared.bundles[0].kind.external.limits, { cpu: "500m", memory: "512Mi" });
  const written = clusterToToml(declared);
  assert.match(written, /^\[bundles\.external\.limits\]\ncpu = "500m"\nmemory = "512Mi"$/m);
  assert.deepEqual(await parseTomlToCluster(written), declared);
  const one = clusterToToml(await parseTomlToCluster(toml({ limits: 'memory = "1Gi"' })));
  assert.match(one, /^\[bundles\.external\.limits\]\nmemory = "1Gi"$/m);
  assert.doesNotMatch(one, /cpu =/);
  const none = await parseTomlToCluster(toml());
  assert.deepEqual(none.bundles[0].kind.external.limits, { cpu: "", memory: "" });
  assert.doesNotMatch(clusterToToml(none), /bundles\.external\.limits|cpu =|memory =/);
});

// ── Every placement applies the number declared ──────────────────────────

const composed = async (text) => parseYaml(emitCompose(await parseTomlToCluster(text))).services.tool;

test("compose applies a CFS quota and period and a byte count, never a suffix it reads in other units", async () => {
  const service = await composed(toml({ limits: 'cpu = "500m"\nmemory = "512M"' }));
  assert.equal(service.cpu_period, CPU_PERIOD_US);
  assert.equal(service.cpu_quota, 50_000);
  // 512M is 512 * 10^6 bytes to Kubernetes, and compose would read "512M" as 512 * 2^20.
  assert.equal(service.mem_limit, "512000000");
  assert.equal(service.cpus, undefined);
  assert.equal(service.deploy, undefined);
  const whole = await composed(toml({ limits: 'cpu = "2"\nmemory = "1Gi"' }));
  assert.deepEqual([whole.cpu_period, whole.cpu_quota, whole.mem_limit], [100_000, 200_000, "1073741824"]);
  const memoryOnly = await composed(toml({ limits: 'memory = "64Mi"' }));
  assert.deepEqual([memoryOnly.cpu_period, memoryOnly.cpu_quota, memoryOnly.mem_limit], [undefined, undefined, "67108864"]);
  const none = await composed(toml());
  for (const key of ["cpu_period", "cpu_quota", "mem_limit"]) assert.equal(none[key], undefined, key);
});

const placed = (kind, runs = "") => toml({
  limits: 'cpu = "1.5"\nmemory = "512Mi"',
  runs,
  placements: `\n[[bundles.placements]]\nenv = "local"\nkind = "${kind}"\nmanifest = "tool.yaml"\n`,
});

async function containerOf(kind, runs = "") {
  const cluster = await parseTomlToCluster(placed(kind, runs));
  const lower = kind === "knative" ? knativeWorkload : kubernetesWorkload;
  const text = lower(cluster.bundles[0], { bundles: cluster.bundles.map(checkableBundle), connections: [], env: "local", declared: cluster });
  const objects = parseAllDocuments(text).map((d) => d.toJSON());
  const pod = objects.find((o) => ["Deployment", "Job", "Service"].includes(o.kind) && o.spec?.template)?.spec.template.spec;
  return { text, container: pod.containers[0] };
}

test("Kubernetes and Knative are given the limits as declared, and no requests, which default to them", async () => {
  for (const [kind, runs] of [["kubernetes", ""], ["kubernetes", "job"], ["knative", ""]]) {
    const { text, container } = await containerOf(kind, runs);
    assert.deepEqual(container.resources, { limits: { cpu: "1.5", memory: "512Mi" } }, `${kind} ${runs}`);
    assert.match(text, /#   - its cpu limit, which its request defaults to/);
    assert.match(text, /#   - its memory limit, which its request defaults to/);
  }
  const cluster = await parseTomlToCluster(toml({ placements: '\n[[bundles.placements]]\nenv = "local"\nkind = "kubernetes"\nmanifest = "tool.yaml"\n' }));
  const none = kubernetesWorkload(cluster.bundles[0], { bundles: cluster.bundles.map(checkableBundle), connections: [], env: "local", declared: cluster });
  assert.doesNotMatch(none, /resources|limit/);
});

// The bundle runs `tool:1`, a local build, so its pin is the [[localBuilds]]
// row for it (ADR-0083, amended 2026-12-09).
const lock = {
  localBuilds: [{
      ref: "tool:1",
      digest: `sha256:${"8".repeat(64)}`,
      rootfs: [{ platform: "linux/arm64", digest: `blake3-256:${"9".repeat(64)}`, image: `sha256:${"8".repeat(64)}` }],
    }],
};
const planOptions = {
  bundle: "tool", workspace: "/w", controlSocket: "/tmp/tool.sock",
  rootfsInCas: () => ({ present: true, casRoot: "/cas" }),
  guestPlatform: () => "linux/arm64",
  platformAdmits: tableAdmits({ "linux/arm64": { admitted: ["linux/arm64"], overlapping: ["linux/arm64"] } }),
};

test("a launch plan carries the limits in LLO's units, and only what is declared", async () => {
  const both = buildLaunchPlan(await parseTomlToCluster(toml({ mode: "microvm", limits: 'cpu = "2"\nmemory = "1Gi"' })), lock, planOptions);
  assert.deepEqual(both.limits, { memoryBytes: 1073741824, cpuQuotaUs: 200_000, cpuPeriodUs: 100_000 });
  const cpuOnly = buildLaunchPlan(await parseTomlToCluster(toml({ mode: "microvm", limits: 'cpu = "250m"' })), lock, planOptions);
  assert.deepEqual(cpuOnly.limits, { cpuQuotaUs: 25_000, cpuPeriodUs: 100_000 });
  const none = buildLaunchPlan(await parseTomlToCluster(toml({ mode: "microvm" })), lock, planOptions);
  assert.equal("limits" in none, false);
});

test("a launch plan refuses a limit JSON cannot carry exactly, naming the field", () => {
  const bundle = (limits) => ({ name: "tool", kind: { external: { limits } } });
  assert.deepEqual(planLimits(bundle({ cpu: "", memory: "" })), null);
  assert.deepEqual(planLimits(bundle({ cpu: "", memory: "9007199254740991" })), { memoryBytes: Number.MAX_SAFE_INTEGER });
  assert.throws(
    () => planLimits(bundle({ cpu: "", memory: "9007199254740992" })),
    /bundle "tool" \[bundles\.external\.limits\] memory "9007199254740992" is more than a launch plan carries exactly/,
  );
  assert.throws(() => planLimits(bundle({ cpu: "1e14", memory: "" })), /cpu "1e14" is more than a launch plan carries exactly/);
  // An undeclared table reads as none, and a declared value is held to ADR-0088 §2 here too.
  assert.equal(planLimits({ name: "tool", kind: { external: {} } }), null);
  assert.throws(() => planLimits(bundle({ cpu: "0.0001", memory: "" })), /more than three decimal places/);
});
