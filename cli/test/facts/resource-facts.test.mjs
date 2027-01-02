// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Resource facts (ADR-0073): imported, never granted; secrets never read.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

import { main as inspectMain, isGitTracked } from "../../commands/inspect.mjs";
import { repositoryVariables, withoutRepositoryVariables } from "../../lib/git-env.mjs";
import { CLOUDFLARE_MAPPING, CLOUDFLARE_SPEC, GOOGLE_MAPPING, GOOGLE_SPEC, KUBERNETES_MAPPING, KUBERNETES_SPEC, importResource, reasonOf, withheldSpots } from "../../lib/facts/cloudflare.mjs";
import { validateMapping } from "../../lib/facts/validate.mjs";
import { WRANGLER_MAPPING, importWrangler } from "../../lib/facts/wrangler.mjs";
import { projectSpec } from "../../../gen/facts-spec.mjs";
import { renderSpec } from "../../lib/facts/object-spec.mjs";
import { FACT_KEYS, isMarked, makeFact, pickPublic } from "../../lib/facts/facts.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { configurationOf, configuredRows } from "../../lib/facts/configuration.mjs";
import { draftCluster } from "../../lib/facts/draft.mjs";
import { importFacts } from "../../lib/facts/import.mjs";
import { resolveRelations } from "../../lib/facts/cloudflare.mjs";
import { buildReport, renderReport } from "../../lib/facts/report.mjs";
import { readShowJson } from "../../lib/facts/terraform.mjs";
import { stringsIn } from "../fixtures/parsed.mjs";
import { changeOf, withChanges } from "../fixtures/plan-changes.mjs";
import { wranglerConfigSchema } from "../fixtures/wrangler-config-schema.mjs";

// A git hook exports GIT_DIR and GIT_INDEX_FILE. A `git add` here that
// inherited them staged this test's file into the repository being pushed
// (cloister-10804d).
const GIT_CLEAN = withoutRepositoryVariables();
const CHECKOUT = fileURLToPath(new URL("../../../", import.meta.url));
/** Every recorded plan and state. */
const RECORDED = execFileSync("git", ["-C", CHECKOUT, "ls-files", "--", "*.show.json"], { env: GIT_CLEAN, encoding: "utf8" }).split("\n").filter(Boolean);

const FIXTURE = fileURLToPath(new URL("../../../test/fixtures/terraform/cloudflare-state.show.json", import.meta.url));
const WRANGLER_FIXTURE = fileURLToPath(new URL("../../../test/fixtures/terraform/wrangler.toml", import.meta.url));
const SPEC_FILES = [
  [CLOUDFLARE_MAPPING, CLOUDFLARE_SPEC, fileURLToPath(new URL("../../lib/facts/spec/cloudflare.schema.json", import.meta.url))],
  [GOOGLE_MAPPING, GOOGLE_SPEC, fileURLToPath(new URL("../../lib/facts/spec/google.schema.json", import.meta.url))],
  [KUBERNETES_MAPPING, KUBERNETES_SPEC, fileURLToPath(new URL("../../lib/facts/spec/kubernetes.schema.json", import.meta.url))],
];
const JSR_FIXTURE = fileURLToPath(new URL("../../../test/fixtures/terraform/oss/jsr-plan.show.json", import.meta.url));
const jsrDoc = () => JSON.parse(readFileSync(JSR_FIXTURE, "utf8"));
/** One declared report section by title; a section with no resources is absent. */
const sectionOf = (report, title) => report.sections.find((s) => s.title === title) ?? { title, accessLabels: [], resources: [] };
const fixture = () => JSON.parse(readFileSync(FIXTURE, "utf8"));
// The router's edges to mache and rosary as this repository's cluster.toml
// declares them (ADR-0075 §9): a connection to a port on each target, and the
// name the router's Worker reads it by, an env row bound to that connection.
const CLUSTER = {
  bundles: [
    {
      name: "cloister-router",
      workerdServiceName: "cloister",
      kind: { external: { env: [
        { name: "MACHE_MCP", connection: "mache-bundle" },
        { name: "ROSARY_BUNDLE", connection: "rosary-bundle" },
      ] } },
    },
    { name: "mache", ports: [{ name: "mcp", port: 7532, appProtocol: "art.http", expose: "cluster" }] },
    { name: "rosary", ports: [{ name: "mcp", socket: "/run/cloister-uds/rosary/rosary.sock", appProtocol: "art.http", expose: "cluster" }] },
  ],
  connections: [
    { from: "cloister-router", name: "mache-bundle", appProtocol: "art.http", targets: [{ env: "compose", bundle: "mache", port: "mcp" }] },
    { from: "cloister-router", name: "rosary-bundle", appProtocol: "art.http", targets: [{ env: "compose", bundle: "rosary", port: "mcp" }] },
  ],
};

test("a fact has no key that could carry authority, and makeFact refuses one by name", () => {
  for (const key of ["grant", "grants", "connection", "connections", "edge", "edges", "wire", "wires", "allow"]) {
    assert.ok(!FACT_KEYS.includes(key));
    assert.throws(
      () => makeFact({ source: "s", address: "a", type: "t", [key]: [] }),
      new RegExp(`cannot carry "${key}".*never authority`),
    );
  }
  assert.throws(() => makeFact({ source: "s", address: "a", type: "t", extra: 1 }), /has no "extra" field/);
  assert.throws(() => makeFact({ source: "s", address: "", type: "t" }), /non-empty "address"/);
});

test("every imported fact has exactly the fact keys and is frozen", () => {
  const { facts } = importFacts(fixture());
  assert.ok(facts.length >= 9);
  for (const fact of facts) {
    assert.deepEqual(Object.keys(fact).sort(), [...FACT_KEYS].sort());
    assert.ok(Object.isFrozen(fact) && Object.isFrozen(fact.attrs));
    assert.throws(() => { fact.attrs.grants = []; }, TypeError);
  }
});

test("no secret, source or identity value in the document reaches a fact or the report", () => {
  const planted = stringsIn(fixture()).flatMap((s) => s.match(/FIXTURE-[A-Z-]+-MUST-NOT-BE-READ/g) ?? []);
  assert.equal(new Set(planted).size, 4, "the fixture plants a worker source, a secret, a json var and a tunnel secret");
  const imported = importFacts(fixture());
  const report = buildReport(imported, CLUSTER);
  const seen = [...stringsIn(imported.facts), ...stringsIn(report), renderReport(report)].join("\n");
  for (const marker of planted) assert.ok(!seen.includes(marker), `${marker} leaked`);
  assert.ok(!seen.includes("fixture@example.com"), "who an Access policy admits is not read");
  assert.ok(!seen.includes("origin.example.com\",") && !/CNAME.*origin\.example\.com/.test(renderReport(report)), "a DNS record's content is not read");
});

test("ids are join keys: the rendered report names resources and prints no id", () => {
  const text = renderReport(buildReport(importFacts(fixture()), CLUSTER));
  assert.match(text, /SESSIONS {2}kv_namespace {2}→ sessions/);
  assert.match(text, /LEDGER {2}d1 {2}→ ledger/);
  assert.ok(!/[0-9a-f]{32}/.test(text), "no 32-hex id");
  assert.ok(!/[0-9a-f]{8}-[0-9a-f]{4}-/.test(text), "no uuid");
});

test("pickPublic drops what the document marks sensitive, and never copies an unlisted key", () => {
  const values = { a: "1", b: "2", c: "3", nested: { x: 1 } };
  assert.deepEqual(pickPublic(values, { b: true }, ["a", "b", "nested"]), { a: "1" });
  assert.ok(isMarked([{}, { text: true }]));
  assert.ok(!isMarked([{}, {}]));
});

/** Why a fact's list is not read, in whole or in part: undefined when it is read whole. */
const listWithheld = (fact, key) => reasonOf(withheldSpots(fact, key).map(({ why }) => why));

test("a whole binding list marked sensitive is withheld, and its wires are reported unknown", () => {
  const doc = fixture();
  const router = doc.values.root_module.child_modules[0].resources[0];
  router.sensitive_values.bindings = true;
  const imported = importFacts(doc);
  const fact = imported.facts.find((f) => f.name === "cloister");
  assert.deepEqual(fact.attrs.bindings, []);
  assert.equal(listWithheld(fact, "bindings"), "marked sensitive");
  const report = buildReport(imported, CLUSTER);
  assert.ok(report.findings.every((f) => f.kind === "unknown"));
  assert.match(report.findings[0].reason, /marked sensitive and were not read/);
});

test("the three finding kinds: evidenced, unknown, undeclared", () => {
  const report = buildReport(importFacts(fixture()), CLUSTER);
  const kinds = report.findings.map((f) => f.kind);
  assert.deepEqual(kinds, ["evidenced", "unknown", "undeclared"]);
  assert.equal(report.findings[0].wire.binding, "MACHE_MCP");
  assert.match(report.findings[1].reason, /no binding named ROSARY_BUNDLE/);
  assert.deepEqual(report.findings[2], {
    kind: "undeclared", from: "cloister-router", binding: { name: "BILLING", type: "service", target: "billing" },
    reason: "declares no connection bound to it",
  });
  // Storage and config bindings are not workload edges and are never "undeclared".
  assert.ok(!report.findings.some((f) => f.binding?.name === "SESSIONS" || f.binding?.name === "API_TOKEN"));
});

test("a report never changes the declared graph, and an undeclared binding adds no wire", () => {
  const cluster = structuredClone(CLUSTER);
  const report = buildReport(importFacts(fixture()), cluster);
  assert.deepEqual(cluster, CLUSTER);
  // One per env row bound to a connection, per target: what CLUSTER declares.
  assert.deepEqual(report.declared, [
    { from: "cloister-router", to: "mache", binding: "MACHE_MCP" },
    { from: "cloister-router", to: "rosary", binding: "ROSARY_BUNDLE" },
  ]);
  assert.ok(!report.declared.some((d) => d.binding === "BILLING"));
});

test("a Worker with no bundle is listed as not in cluster.toml and yields no finding", () => {
  const report = buildReport(importFacts(fixture()), CLUSTER);
  assert.equal(report.workloads.find((w) => w.name === "reports").bundle, "");
  assert.match(renderReport(report), /reports {2}Worker {2}\(not in cluster\.toml\)/);
  assert.ok(!report.findings.some((f) => f.from === "reports"));
});

test("types with no adapter are counted, not silently dropped; a data source that no mapping names is neither read nor counted", () => {
  const { skipped, facts } = importFacts(fixture());
  assert.deepEqual(skipped, { cloudflare_ruleset: 1 });
  assert.ok(!facts.some((f) => f.address.startsWith("data.")));
  assert.match(renderReport(buildReport(importFacts(fixture()), CLUSTER)), /Not read[\s\S]*1 {2}cloudflare_ruleset/);
});

test("a plan that failed is refused, since it does not have what could not be planned", () => {
  const doc = jsrDoc();
  assert.throws(() => importFacts({ ...doc, errored: true }), new Error(
    "the plan failed (its `errored` is true), so what could not be planned is missing from it. Correct what `terraform plan` reported, then render the new plan",
  ));
  assert.deepEqual(importFacts({ ...doc, errored: false }), importFacts(doc));
});

test("a plan that says it is not complete is read, and the report and the draft say so first", () => {
  const doc = jsrDoc();
  const said = "the plan is not complete (its `complete` is false), as when it is made with `-target`";
  const [partial, whole] = [importFacts({ ...doc, complete: false }), importFacts({ ...doc, complete: true })];
  assert.deepEqual(whole, importFacts(doc));
  const [report, { findings }] = [buildReport(partial, CLUSTER), buildReport(whole, CLUSTER)];
  assert.ok(findings.length > 0);
  assert.deepEqual(report.findings, [{ kind: "unknown", unchecked: true, reason: `${said}. What it leaves out is not checked` }, ...findings]);
  assert.match(renderReport(report), /\n {2}unknown: the plan is not complete /);
  assert.deepEqual(draftCluster(partial, { env: "prod" }).notes, [`${said}. What it leaves out is not drafted`, ...draftCluster(whole, { env: "prod" }).notes]);
});

test("the reader refuses an unknown format version, a raw state file and a non-object", () => {
  assert.throws(() => readShowJson({ format_version: "2.0", values: {} }), /format_version "2\.0" is not supported/);
  assert.throws(() => readShowJson({ format_version: "0.2", values: {} }), /not supported/);
  assert.throws(() => readShowJson({ version: 4, serial: 9, lineage: "x", resources: [] }), /raw \.tfstate.*show -json/s);
  assert.throws(() => readShowJson({}), /no format_version/);
  assert.throws(() => readShowJson([]), /not a JSON object/);
});

test("a plan document is read from planned_values", () => {
  const doc = fixture();
  doc.planned_values = doc.values;
  delete doc.values;
  const imported = importFacts(withChanges(doc));
  assert.equal(imported.kind, "plan");
  assert.ok(imported.facts.length >= 9);
});

test("the mapping reads only scalars it names: a fact holds no nested value it was not built to hold", () => {
  for (const [type, entry] of Object.entries(CLOUDFLARE_MAPPING.types)) {
    const fact = importResource({
      address: `x.${type}`, type, name: "x",
      values: { unexpected_secret: "FIXTURE-UNLISTED", nested: { deep: "FIXTURE-UNLISTED" } },
      markers: {},
    }, entry);
    assert.ok(!stringsIn(fact).some((s) => s.includes("FIXTURE-UNLISTED")), type);
  }
});

test("committed fixtures are synthetic: reserved names and repeated-digit ids only", () => {
  // Hostnames live in resource VALUES (addresses like `cloudflare_zone.example`
  // are Terraform names, not hosts), so walk the values with their keys.
  const hosts = [];
  const walk = (value, key) => {
    if (typeof value === "string") {
      if (key === "main_module" || key === "compatibility_date") return;
      const host = value.match(/^(?:[a-z]+:\/\/)?([a-z0-9-]+(?:\.[a-z0-9-]+)+)(?::\d+)?(?:\/.*)?$/)?.[1];
      if (host) hosts.push(host);
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) walk(v, k);
    }
  };
  const doc = fixture();
  const resources = [...doc.values.root_module.resources, ...doc.values.root_module.child_modules.flatMap((m) => m.resources)];
  for (const resource of resources) walk(resource.values, "");
  assert.ok(hosts.length >= 4, "the fixture has hostnames to check");
  for (const host of hosts) assert.match(host, /(^|\.)example\.com$/, `${host} is not a reserved example name`);

  const ids = stringsIn(doc).flatMap((s) => s.match(/[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g) ?? []);
  assert.ok(ids.length >= 6, "the fixture has ids to check");
  for (const id of ids) assert.equal(new Set(id.replaceAll("-", "")).size, 1, `${id} does not look synthetic`);
});

test("inspect refuses a file git tracks, before reading it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inspect-tracked-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir, env: GIT_CLEAN });
    const file = join(dir, "state.json");
    writeFileSync(file, "this is not JSON; reading it would fail differently");
    assert.equal(isGitTracked(file), false);
    execFileSync("git", ["add", "state.json"], { cwd: dir, env: GIT_CLEAN });
    assert.equal(isGitTracked(file), true);
    const errors = [];
    const code = await inspectMain(["--terraform", file], { log: () => {}, errLog: (m) => errors.push(m) });
    assert.equal(code, 2);
    assert.match(errors.join("\n"), /tracked by git.*must not be committed/s);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("inspect prints the report for an untracked copy, and refuses bad usage by name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inspect-ok-"));
  try {
    const file = join(dir, "state.json");
    cpSync(FIXTURE, file);
    const out = [];
    const errors = [];
    const io = { log: (m) => out.push(m), errLog: (m) => errors.push(m), isGitTracked: () => false };
    assert.equal(await inspectMain(["--terraform", file, "--json"], io), 0);
    const report = JSON.parse(out.join("\n"));
    assert.equal(report.document.kind, "state");
    assert.ok(Array.isArray(report.findings));

    assert.equal(await inspectMain([], io), 2);
    assert.equal(await inspectMain(["--terraform", join(dir, "missing.json")], io), 2);
    assert.equal(await inspectMain(["--terraform", file, "--dir", dir], io), 2);
    assert.match(errors.join("\n"), /--terraform <file>.*or --wrangler <file> is required[\s\S]*no such file[\s\S]*no cluster\.toml/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- spec-driven mapping (ADR-0073 §3) ----

const clone = (x) => structuredClone(x);

test("mapping-vs-spec validation refuses each violation by name", () => {
  const bad = (edit) => { const m = clone(CLOUDFLARE_MAPPING); edit(m); return m; };
  const T = "cloudflare_zero_trust_tunnel_cloudflared";
  assert.doesNotThrow(() => validateMapping(CLOUDFLARE_MAPPING, CLOUDFLARE_SPEC));
  assert.throws(
    () => validateMapping(bad((m) => { m.types.cloudflare_nonexistent = { name: "x" }; }), CLOUDFLARE_SPEC),
    /unknown resource type "cloudflare_nonexistent"/,
  );
  assert.throws(
    () => validateMapping(bad((m) => { m.types[T].read = ["no_such_attribute"]; }), CLOUDFLARE_SPEC),
    /unknown attribute "cloudflare_zero_trust_tunnel_cloudflared\.no_such_attribute"/,
  );
  assert.throws(
    () => validateMapping(bad((m) => { m.types[T].read = ["tunnel_secret"]; }), CLOUDFLARE_SPEC),
    /sensitive attribute "cloudflare_zero_trust_tunnel_cloudflared\.tunnel_secret"/,
  );
  assert.throws(
    () => validateMapping(bad((m) => { m.types.cloudflare_workers_script.read = ["bindings"]; }), CLOUDFLARE_SPEC),
    /attribute "cloudflare_workers_script\.bindings" is not a scalar/,
  );
  assert.throws(
    () => validateMapping(bad((m) => { m.types.cloudflare_workers_route.relations[0].toType = "cloudflare_nope"; }), CLOUDFLARE_SPEC),
    /targets unknown type "cloudflare_nope"/,
  );
  assert.throws(
    () => validateMapping(bad((m) => { m.types.cloudflare_workers_route.relations[0].toAttr = "nope"; }), CLOUDFLARE_SPEC),
    /targets bad attribute: unknown attribute "cloudflare_workers_script\.nope"/,
  );
});

test("every attribute in the real mapping exists in the vendored spec and is not sensitive", () => {
  // validateMapping throws on the first violation; also assert the spec itself marks no mapped path sensitive.
  validateMapping(CLOUDFLARE_MAPPING, CLOUDFLARE_SPEC);
  for (const [type, entry] of Object.entries(CLOUDFLARE_MAPPING.types)) {
    const attrs = CLOUDFLARE_SPEC.resources[type].attributes;
    for (const path of [entry.name, ...(entry.read ?? []), ...(entry.ids ?? [])].filter(Boolean)) {
      assert.equal(attrs[path]?.sensitive, false, `${type}.${path}`);
    }
  }
  assert.ok(!CLOUDFLARE_MAPPING.types.cloudflare_connectivity_directory_service.read.includes("host"));
});

test("the spec projection is reproducible from the providers schema", (t) => {
  const source = process.env.FACTS_PROVIDERS_SCHEMA;
  if (!source) {
    // Fails rather than skips under FACTS_SOURCES_REQUIRED=1: gen/facts-sources.mjs --check, which CI's facts-checked job runs.
    if (process.env.FACTS_SOURCES_REQUIRED === "1") assert.fail("FACTS_SOURCES_REQUIRED=1 and FACTS_PROVIDERS_SCHEMA is not set");
    t.skip("set FACTS_PROVIDERS_SCHEMA to a `tofu providers schema -json` file to check the projection byte for byte (node gen/facts-sources.mjs fetches it)");
    return;
  }
  const schema = JSON.parse(readFileSync(source, "utf8"));
  for (const [mapping, vendored, file] of SPEC_FILES) {
    assert.equal(renderSpec(projectSpec(schema, vendored.version, mapping)), readFileSync(file, "utf8"), file);
  }
});

test("each key the wrangler mapping reads is a key of the pinned wrangler's config, by wrangler's own schema", () => {
  const schema = wranglerConfigSchema();
  /** Each form `node` may take: itself, or what it refers to, and each of its alternatives. */
  const forms = (node) => {
    if (node === undefined) return [];
    if (node.$ref !== undefined) return forms(schema.definitions[node.$ref.slice("#/definitions/".length)]);
    return [node, ...[node.anyOf, node.oneOf, node.allOf].flatMap((alternatives) => (alternatives ?? []).flatMap(forms))];
  };
  /** The forms of what `key` names: each name a table's, and a name with `[]` after it a list's rows. */
  const named = (key) => key.split(".").reduce((tables, part) => {
    const values = tables.flatMap((table) => forms(table.properties?.[part.replace("[]", "")]));
    return part.endsWith("[]") ? values.flatMap((value) => forms(value.items)) : values;
  }, forms(schema));
  assert.deepEqual(WRANGLER_MAPPING.keys.filter((key) => named(key).length === 0), []);
  // And one it does not have is told from one it has.
  assert.deepEqual(["not_a_key", "services[].nope", "name[]"].filter((key) => named(key).length > 0), []);
});

test("a wrangler.toml's bindings are read, and its vars never reach a fact or the report", () => {
  assert.equal(parseToml(readFileSync(WRANGLER_FIXTURE, "utf8")).vars.API_TOKEN, "FIXTURE-VAR-MUST-NOT-BE-READ");
  const fact = importWrangler(WRANGLER_FIXTURE);
  assert.equal(fact.type, "wrangler_worker");
  assert.equal(fact.source, "wrangler");
  assert.equal(fact.name, "cloister");
  assert.deepEqual(fact.attrs.bindings.map((b) => [b.name, b.type]), [
    ["MACHE_MCP", "service"], ["BILLING", "service"], ["SESSIONS", "kv_namespace"], ["LEDGER", "d1"],
  ]);
  const report = buildReport({ facts: [fact], skipped: {} }, CLUSTER);
  const seen = [...stringsIn(fact), ...stringsIn(report), renderReport(report)].join("\n");
  assert.ok(!seen.includes("FIXTURE-VAR-MUST-NOT-BE-READ"));
  assert.deepEqual(report.findings.map((f) => f.kind), ["evidenced", "unknown", "undeclared"]);
});

test("wrangler and Terraform describing one Worker list it once, as in both, and resolve ids exactly", () => {
  const imported = importFacts(fixture());
  imported.facts.push(importWrangler(WRANGLER_FIXTURE));
  const report = buildReport(imported, CLUSTER);
  assert.equal(report.workloads.filter((w) => w.name === "cloister").length, 1);
  assert.equal(report.workloads.find((w) => w.name === "cloister").source, "both");
  assert.match(renderReport(report), /cloister {2}Worker {2}\(in both\)/);
  assert.match(renderReport(report), /SESSIONS {2}kv_namespace {2}→ sessions/);
});

test("wrangler config refusals: jsonc is unsupported by name, a nameless config is refused", () => {
  const dir = mkdtempSync(join(tmpdir(), "wrangler-bad-"));
  try {
    writeFileSync(join(dir, "wrangler.jsonc"), "{}");
    assert.throws(() => importWrangler(join(dir, "wrangler.jsonc")), /wrangler\.jsonc is not supported/);
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ vars: { A: "FIXTURE-VAR-MUST-NOT-BE-READ" } }));
    assert.throws(() => importWrangler(join(dir, "wrangler.json")), /has no name/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A small synthetic Terraform document built from resource stubs. */
function docOf(resources) {
  return {
    format_version: "1.0",
    values: {
      root_module: {
        resources: resources.map(([type, name, values]) => ({
          address: `${type}.${name}`, mode: "managed", type, name,
          provider_name: "registry.opentofu.org/cloudflare/cloudflare", values, sensitive_values: {},
        })),
      },
    },
  };
}
const zeros = "0".repeat(32);
const ones = "1".repeat(32);

test("report: a dangling route, and the route-to-tunnel request path by exact host", () => {
  const imported = importFacts(docOf([
    ["cloudflare_workers_script", "a", { script_name: "edge", account_id: zeros }],
    ["cloudflare_workers_route", "ok", { pattern: "app.example.com/*", script: "edge", zone_id: zeros }],
    ["cloudflare_workers_route", "dangling", { pattern: "gone.example.com/*", script: "ghost", zone_id: zeros }],
    ["cloudflare_workers_route", "wild", { pattern: "*.example.com/*", script: "edge", zone_id: zeros }],
    ["cloudflare_zero_trust_tunnel_cloudflared", "t", { id: ones, account_id: zeros, name: "origin" }],
    ["cloudflare_zero_trust_tunnel_cloudflared_config", "c", {
      tunnel_id: ones, account_id: zeros,
      config: { ingress: [
        { hostname: "app.example.com", service: "http://localhost:8080" },
        { hostname: "other.example.com", service: "http://localhost:9090" },
      ] },
    }],
  ]));
  const report = buildReport(imported, undefined);
  const text = renderReport(report);
  assert.match(text, /gone\.example\.com\/\*  → ghost \(not in this document\)/);
  assert.match(text, /app\.example\.com\/\*  → edge\n/);
  assert.deepEqual(report.requestPaths, [
    { host: "app.example.com", script: "edge", tunnel: "origin", service: "http://localhost:8080" },
  ]);
  assert.match(text, /app\.example\.com: route → edge; tunnel origin → http:\/\/localhost:8080/);
  assert.ok(!text.includes("other.example.com: route"), "no join without an exact host match");
});

test("report: an unresolved tunnel is (unnamed); a relation that matches nothing resolves to null", () => {
  const imported = importFacts(docOf([
    ["cloudflare_workers_route", "r", { pattern: "app.example.com/*", script: "edge", zone_id: zeros }],
    ["cloudflare_zero_trust_tunnel_cloudflared_config", "c", {
      tunnel_id: ones, account_id: zeros, config: { ingress: [{ hostname: "app.example.com", service: "http://localhost:1" }] },
    }],
  ]));
  assert.match(renderReport(buildReport(imported, undefined)), /tunnel \(unnamed\) → http:\/\/localhost:1/);
  const config = imported.facts.find((f) => f.type.endsWith("_config"));
  assert.equal(resolveRelations(config, imported.facts)[0].to, null);
});

test("report: with no Worker in the inputs, each connection from a bundle that runs as one is unknown once, and names the Worker", () => {
  const imported = importFacts(docOf([["cloudflare_d1_database", "d", { id: ones, uuid: ones, name: "ledger" }]]));
  const report = buildReport(imported, CLUSTER);
  // A bundle whose Worker is not in the inputs is checked as any other
  // workload is, by what it is started with. Nothing here is named for it,
  // and the Worker it declares it runs as (workerdServiceName) is not here
  // either: the reason names that Worker, and where one is read from.
  const reason = 'no workload named "cloister-router" in these inputs, and no Worker "cloister", the one it runs as (pass --wrangler <file>)';
  assert.deepEqual(report.findings, [
    { kind: "unknown", connection: { from: "cloister-router", name: "mache-bundle", to: "mache", env: "compose" }, reason },
    { kind: "unknown", connection: { from: "cloister-router", name: "rosary-bundle", to: "rosary", env: "compose" }, reason },
  ]);
  assert.match(
    renderReport(report),
    / {2}unknown {5}cloister-router → mache \(connection "mache-bundle", env compose\): no workload named "cloister-router" in these inputs, and no Worker "cloister", the one it runs as \(pass --wrangler <file>\)\n/,
  );
});

test("report: a source that declares no Worker is named alone when nothing in the inputs is named for it", () => {
  const imported = importFacts(docOf([["cloudflare_d1_database", "d", { id: ones, uuid: ones, name: "ledger" }]]));
  const cluster = structuredClone(CLUSTER);
  delete cluster.bundles[0].workerdServiceName;
  const report = buildReport(imported, cluster);
  assert.deepEqual(report.findings.map((f) => f.reason), [
    'no workload named "cloister-router" in these inputs',
    'no workload named "cloister-router" in these inputs',
  ]);
});

test("report: a connection from a Worker in the inputs with no env row bound to it has no binding name to look for", () => {
  const cluster = structuredClone(CLUSTER);
  cluster.bundles.push({ name: "audit-log", ports: [{ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster" }] });
  cluster.connections.push({ from: "cloister-router", name: "audit", appProtocol: "art.http", targets: [{ env: "compose", bundle: "audit-log", port: "http" }] });
  const report = buildReport(importFacts(fixture()), cluster);
  // The two connections the router's env rows are bound to are checked by
  // its Worker's bindings, and give the binding findings; this one is not.
  assert.deepEqual(report.findings.filter((f) => f.connection), [{
    kind: "unknown",
    connection: { from: "cloister-router", name: "audit", to: "audit-log", env: "compose" },
    reason: '"cloister-router" is a Worker in these inputs, and no env row is bound to connection "audit", so there is no binding name to look for',
  }]);
});

test("report: a binding whose env row is bound to a connection with no target in --env is undeclared there, and says why", () => {
  const report = buildReport(importFacts(fixture()), CLUSTER, { env: "staging" });
  assert.deepEqual(report.declared, []);
  assert.deepEqual(report.findings.filter((f) => f.kind === "undeclared"), [
    {
      kind: "undeclared", from: "cloister-router", binding: { name: "MACHE_MCP", type: "service", target: "mache" },
      reason: 'binds it to connection "mache-bundle", which has no target in env "staging"',
    },
    {
      kind: "undeclared", from: "cloister-router", binding: { name: "BILLING", type: "service", target: "billing" },
      reason: "declares no connection bound to it",
    },
  ]);
  assert.match(
    renderReport(report),
    / {2}undeclared {2}cloister-router binds MACHE_MCP \(service → mache\), and cluster\.toml binds it to connection "mache-bundle", which has no target in env "staging"\n/,
  );
});

test("report: private services are listed with type and ports, and `host` is never read", () => {
  const imported = importFacts(docOf([
    ["cloudflare_connectivity_directory_service", "s", {
      id: ones, service_id: ones, account_id: zeros, name: "internal-api", type: "http",
      http_port: 8080, https_port: 8443, host: { hostname: "FIXTURE-HOST-MUST-NOT-BE-READ.example.com" },
    }],
  ]));
  const text = renderReport(buildReport(imported, undefined));
  assert.match(text, /Private services:\n {2}internal-api {2}http {2}\(http 8080, https 8443\)/);
  assert.ok(!text.includes("FIXTURE-HOST-MUST-NOT-BE-READ"));
});

test("inspect accepts --wrangler alone, with --terraform, and does not refuse a tracked wrangler file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inspect-wrangler-"));
  try {
    const out = [];
    const errors = [];
    const io = { log: (m) => out.push(m), errLog: (m) => errors.push(m), isGitTracked: () => true };
    assert.equal(await inspectMain(["--wrangler", WRANGLER_FIXTURE, "--json"], io), 0);
    const alone = JSON.parse(out.pop());
    // No document: the declared report says so with an empty kind (ADR-0077).
    assert.equal(alone.document.kind, "");
    assert.equal(alone.workloads[0].name, "cloister");

    const tf = join(dir, "state.json");
    cpSync(FIXTURE, tf);
    const untracked = { ...io, isGitTracked: () => false };
    assert.equal(await inspectMain(["--terraform", tf, "--wrangler", WRANGLER_FIXTURE, "--json"], untracked), 0);
    assert.equal(JSON.parse(out.pop()).workloads.find((w) => w.name === "cloister").source, "both");

    // The tracked-file refusal still applies to the Terraform document, and only to it.
    assert.equal(await inspectMain(["--terraform", tf, "--wrangler", WRANGLER_FIXTURE], io), 2);
    assert.match(errors.join("\n"), /tracked by git/);
    assert.equal(await inspectMain(["--wrangler", join(dir, "missing.toml")], io), 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Hostile inputs (the review of PR #298) ───────────────────────────────

/** What a terminal acts on: a control character, or a line's end that is none. A printed text's own line breaks aside. */
const ACTED_ON = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029]/;

test("a name with a newline or terminal escape cannot forge a report line", async (t) => {
  const doc = fixture();
  const router = doc.values.root_module.child_modules[0].resources[0];
  router.values.bindings[0].name = "B\nFindings:\n  evidenced   x → y (z): bound as d1\x1b[2J\r";
  const NAME = "cloister\n  evidenced   a → b (X): forged\u009b2J\u2028";
  router.values.script_name = NAME;
  const text = renderReport(buildReport(importFacts(doc), CLUSTER));
  assert.ok(!ACTED_ON.test(text), "no control character reaches the text report");
  assert.equal(text.split("\n").filter((l) => /^Findings:$/.test(l)).length, 1, "exactly one Findings header");
  assert.ok(!text.split("\n").some((l) => /^ {2}evidenced {3}(x → y|a → b)/.test(l)), "no forged finding line");
  assert.ok(text.includes("cloister\\u000a  evidenced   a → b (X): forged\\u009b2J\\u2028"), "each is written as its escape");
  // The JSON report holds none either, and gives the name as the document has it.
  const { code, out } = await inspected(t, doc, "--json");
  assert.equal(code, 0);
  assert.ok(!ACTED_ON.test(out), "no control character reaches the JSON report");
  assert.ok(JSON.parse(out).workloads.some((w) => w.name === NAME));
});

/** What `cloister inspect --terraform` ends with and prints of `doc`, given as a document or as a file's text. */
async function inspected(t, doc, ...flags) {
  const dir = mkdtempSync(join(tmpdir(), "inspect-names-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "document.json");
  writeFileSync(file, typeof doc === "string" ? doc : JSON.stringify(doc));
  const [out, err] = [[], []];
  const code = await inspectMain(["--terraform", file, ...flags], { log: (m) => out.push(m), errLog: (m) => err.push(m), isGitTracked: () => false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("a name with a newline cannot write a line of a draft", async (t) => {
  const doc = jsrDoc();
  const type = 'made_up\n[[bundles]]\nname = "made-up"';
  const resource = { address: "made_up.one", mode: "managed", type, name: "one", provider_name: "registry.terraform.io/example/made-up", values: {}, sensitive_values: {} };
  doc.planned_values.root_module.resources = [...(doc.planned_values.root_module.resources ?? []), resource];
  doc.resource_changes = [...(doc.resource_changes ?? []), changeOf(resource)];
  const { code, out } = await inspected(t, doc, "--draft", "--env", "prod");
  assert.equal(code, 0);
  assert.ok(out.split("\n").includes('#   - 1 made_up\\u000a[[bundles]]\\u000aname = "made-up" resource was not read: no mapping describes that type'), out);
  assert.ok(!(parseToml(out).bundles ?? []).some((b) => b.name === "made-up"));
});

test("a refusal of a document is one line, whatever the names in it hold", async (t) => {
  const NAME = "x\ncloister inspect: 0 findings\u001b[2J\u009b";
  const SHOWN = "x\\u000acloister inspect: 0 findings\\u001b[2J\\u009b";
  const resource = { address: `made_up.${NAME}`, mode: "managed", type: "made_up", name: NAME, provider_name: "registry.terraform.io/example/made-up", values: {}, sensitive_values: {} };
  const planOf = (...changes) => ({ format_version: "1.2", planned_values: { root_module: { resources: [resource] } }, resource_changes: changes });
  for (const [doc, says] of [
    [planOf(), `the plan describes no change for made_up.${SHOWN} (resource_changes)`],
    [planOf(changeOf(resource), changeOf(resource)), `the plan describes two changes for made_up.${SHOWN} (resource_changes)`],
    [planOf({ ...changeOf(resource), change: {} }), `the plan's change for made_up.${SHOWN} has no after_unknown object`],
  ]) {
    const { code, err } = await inspected(t, doc);
    assert.equal(code, 1);
    assert.ok(err.startsWith(`cloister inspect: ${says}`), err);
    assert.ok(!ACTED_ON.test(err) && !err.includes("\n"), err);
  }
  // And one of what a flag asks of it: a job whose two containers are not named by the flag.
  const job = jsrDoc();
  const container = (name) => ({ name, image: "registry.example.com/job:1" });
  const batch = {
    address: "kubernetes_manifest.batch", mode: "managed", type: "kubernetes_manifest", name: "batch", provider_name: "registry.terraform.io/hashicorp/kubernetes", sensitive_values: {},
    values: { manifest: { apiVersion: "batch/v1", kind: "Job", metadata: { name: "batch" }, spec: { template: { spec: { containers: [container("one"), container(NAME)] } } } } },
  };
  job.planned_values.root_module.resources = [...(job.planned_values.root_module.resources ?? []), batch];
  job.resource_changes = [...(job.resource_changes ?? []), changeOf(batch)];
  const { code, err } = await inspected(t, job, "--draft", "--env", "prod", "--container", "batch=two");
  assert.equal(code, 2);
  assert.equal(err, `cloister inspect: --container batch=two: "batch" runs no container "two"; it runs "one", "${SHOWN}"`);
});

test("a document that is no JSON is refused with nothing of it repeated, since a rendered document is a secret", async (t) => {
  for (const text of ['{"password": not-a-secret, "b": 1}', "Resource \u001b[2J\n", ""]) {
    const { code, out, err } = await inspected(t, text);
    assert.deepEqual([code, out, err], [1, "", "cloister inspect: the Terraform document is not JSON; expected `terraform show -json` output"]);
  }
});

test("a malformed sensitivity marker fails closed", () => {
  for (const marker of ["true", 1, null, { 0: true }]) {
    const doc = fixture();
    const router = doc.values.root_module.child_modules[0].resources[0];
    router.sensitive_values.bindings = marker;
    const fact = importFacts(doc).facts.find((f) => f.type === "cloudflare_workers_script" && listWithheld(f, "bindings"));
    assert.ok(fact, `a bindings marker of ${JSON.stringify(marker)} withholds the list`);
    assert.deepEqual(fact.attrs.bindings, []);
  }
  for (const marker of ["true", 1, null, {}, []]) {
    assert.deepEqual(pickPublic({ a: "secret" }, { a: marker }, ["a"]), {}, `scalar marker ${JSON.stringify(marker)}`);
  }
  assert.deepEqual(pickPublic({ a: "x" }, "true", ["a"]), {}, "a non-object row marker reads nothing");
  assert.ok(isMarked("true") && isMarked(1) && isMarked(null));
});

test("a marker list shorter than the rows withholds the unmarked rows", () => {
  const doc = fixture();
  const router = doc.values.root_module.child_modules[0].resources[0];
  router.sensitive_values.bindings = [{}, {}];
  const fact = importFacts(doc).facts.find((f) => f.address.endsWith("cloudflare_workers_script.router"));
  assert.equal(fact.attrs.bindings.length, 2);
  assert.equal(listWithheld(fact, "bindings"), "marked sensitive");
});

test("a resource or binding type named after an Object.prototype member is not mapped and does not crash", () => {
  for (const type of ["toString", "constructor", "hasOwnProperty", "__proto__", "valueOf"]) {
    const doc = fixture();
    const resources = doc.values.root_module.child_modules[0].resources;
    resources.push({ address: `x.${type}`, mode: "managed", type, name: "x", values: { Object: "FIXTURE-PROTO", name: "FIXTURE-PROTO" }, sensitive_values: {} });
    resources[0].values.bindings.push({ name: "ODD", type, service: "mache" });
    resources[0].sensitive_values.bindings.push({});
    const imported = importFacts(doc);
    assert.equal(imported.skipped[type], 1, `${type} is counted as not read`);
    assert.ok(!imported.facts.some((f) => f.type === type));
    const report = buildReport(imported, CLUSTER);
    assert.ok(!stringsIn(report).some((s) => s.includes("FIXTURE-PROTO")));
    assert.ok(!report.findings.some((f) => f.binding?.name === "ODD"), "an unmapped binding type is not a workload edge");
  }
});

test("a Worker with 100,000 bindings is reported in well under ten seconds", () => {
  const doc = fixture();
  const router = doc.values.root_module.child_modules[0].resources[0];
  router.values.bindings = Array.from({ length: 100_000 }, (_, i) => ({ name: `B${i}`, type: "service", service: `s${i}` }));
  router.sensitive_values.bindings = router.values.bindings.map(() => ({}));
  const started = Date.now();
  const report = buildReport(importFacts(doc), CLUSTER);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  assert.equal(report.workloads.find((w) => w.name === "cloister").bindings.length, 100_000);
});

test("inspect refuses a symlink that points at a tracked file", async () => {
  const repo = mkdtempSync(join(tmpdir(), "inspect-link-repo-"));
  const outside = mkdtempSync(join(tmpdir(), "inspect-link-out-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: repo, env: GIT_CLEAN });
    writeFileSync(join(repo, "state.json"), "{}");
    execFileSync("git", ["add", "state.json"], { cwd: repo, env: GIT_CLEAN });
    const link = join(outside, "link.json");
    symlinkSync(join(repo, "state.json"), link);
    const errors = [];
    assert.equal(await inspectMain(["--terraform", link], { log: () => {}, errLog: (m) => errors.push(m) }), 2);
    assert.match(errors.join("\n"), /tracked by git/);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a Durable Object binding with no script named is shown as a class in the same Worker", () => {
  const doc = fixture();
  const router = doc.values.root_module.child_modules[0].resources[0];
  router.values.bindings.push({ name: "AGENT", type: "durable_object_namespace", class_name: "Agent" });
  router.sensitive_values.bindings.push({});
  const report = buildReport(importFacts(doc), CLUSTER);
  assert.match(renderReport(report), /AGENT {2}durable_object_namespace {2}→ \(this Worker, class Agent\)/);
});

// ---- plan references, Google types, the jsr plan (cloister-ca2582) ----

const jsrReport = () => buildReport(importFacts(jsrDoc()), CLUSTER);
const jsrText = () => renderReport(jsrReport());

test("jsr plan: both Workers appear and the LB's FRONTEND binding resolves to the frontend Worker", () => {
  const text = jsrText();
  assert.match(text, /deno-registry3-staging-jsr-lb {2}Worker/);
  assert.match(text, /deno-registry3-staging-jsr-frontend {2}Worker/);
  assert.match(text, /LB {2}service {2}→ deno-registry3-staging-jsr-lb\n/);
  assert.match(text, /FRONTEND {2}service {2}→ deno-registry3-staging-jsr-frontend\n/);
  assert.ok(!text.includes("not in this document"));
  const frontend = jsrReport().workloads.find((w) => w.name.endsWith("-frontend"));
  assert.ok(frontend.bindings.some((b) => b.name === "ASSETS"), "the version's bindings belong to the Worker");
});

test("jsr plan: the Cloud Run reference is listed as an observation, with no wire or finding", () => {
  const report = jsrReport();
  assert.match(renderReport(report), /Referenced by configuration:\n(?:.*\n)*? {2}deno-registry3-staging-jsr-lb: bindings reference google_cloud_run_v2_service registry-api\n/);
  assert.ok(!report.referencedByConfiguration.some((r) => r.workload.endsWith("-lb") && r.type === "cloudflare_r2_bucket"), "resolved bucket bindings are not repeated");
  assert.deepEqual(report.findings.map((f) => f.kind), ["unknown", "unknown"]);
  // What it looks up is nothing that this configuration wires in.
  const doc = jsrDoc();
  const { bindings } = doc.configuration.root_module.resources.find((r) => r.address === "cloudflare_workers_script.jsr_lb").expressions;
  bindings.references.push("data.google_cloud_run_v2_service.rates.uri", "data.google_cloud_run_v2_service.rates");
  assert.deepEqual(buildReport(importFacts(doc), CLUSTER).referencedByConfiguration, report.referencedByConfiguration);
});

test("jsr plan: Cloud Run services, invokers, Cloud SQL, queues and R2 buckets", () => {
  const text = jsrText();
  assert.equal(sectionOf(jsrReport(), "Cloud Run services").resources.length, 2);
  assert.match(text, /registry-api {2}us-central1 {2}INGRESS_TRAFFIC_ALL\n {4}invoker: allUsers {2}\(public\)/);
  assert.match(text, /registry-api-tasks {2}us-central1 {2}INGRESS_TRAFFIC_INTERNAL_ONLY\n {4}invoker: serviceAccount:task-dispatcher@[^\n]*\n/);
  assert.ok(!/serviceAccount:[^\n]*\(public\)/.test(text));
  assert.match(text, /Databases:\n {2}main-pg15 {2}POSTGRES_15 {2}us-central1/);
  assert.equal(sectionOf(jsrReport(), "Queues").resources.length, 3);
  for (const q of ["email-delivery", "npm-tarball-build-tasks2", "publishing-tasks"]) assert.match(text, new RegExp(`Queues:\\n(?:.*\\n)*? {2}${q} {2}us-central1`));
  assert.match(text, /Storage:\n(?: {2}.*\n)* {2}r2 {2}deno-registry3-staging-modules\n/);
  assert.equal(jsrReport().storage.filter((s) => s.kind === "r2").length, 5);
});

test("jsr plan: each Cloud Run service's limits are read and drafted as JSR writes them, and check clean (ADR-0088 §5)", async () => {
  // JSR's own configuration: one CPU each, 1Gi for the API and 2Gi for its tasks.
  const cluster = await parseTomlToCluster(draftCluster(importFacts(jsrDoc()), { env: "staging", name: "jsr" }).toml);
  const limitsOf = (name) => ({ ...cluster.bundles.find((b) => b.name === name).kind.external.limits });
  assert.deepEqual(limitsOf("registry-api"), { cpu: "1", memory: "1Gi" });
  assert.deepEqual(limitsOf("registry-api-tasks"), { cpu: "1", memory: "2Gi" });
  const limits = buildReport(importFacts(jsrDoc()), cluster, { env: "staging" }).findings.filter((f) => f.value?.field === "limit");
  assert.deepEqual(limits.map((f) => [f.kind, f.value.bundle, f.value.name, f.matched]).sort(), [
    ["evidenced", "registry-api", "cpu", 'the same limit, "1"'],
    ["evidenced", "registry-api", "memory", 'the same limit, "1Gi"'],
    ["evidenced", "registry-api-tasks", "cpu", 'the same limit, "1"'],
    ["evidenced", "registry-api-tasks", "memory", 'the same limit, "2Gi"'],
  ]);
});

test("jsr plan: a service with no invoker row says unknown", () => {
  const doc = jsrDoc();
  doc.planned_values.root_module.resources = doc.planned_values.root_module.resources.filter((r) => !r.type.endsWith("_iam_member"));
  const text = renderReport(buildReport(importFacts(doc), CLUSTER));
  assert.equal(text.split("invoker: unknown (no access row in this document; access rows are non-authoritative)").length - 1, 2);
});

test("jsr plan: no id-shaped string, project id or plain_text value in text or JSON", () => {
  const imported = importFacts(jsrDoc());
  const report = buildReport(imported, CLUSTER);
  const out = `${renderReport(report)}\n${JSON.stringify(report)}`;
  assert.ok(!/[0-9a-f]{32}/.test(out) && !/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}/.test(out), "no id-shaped string");
  // The `project` id is a join key too, but resource names and service-account
  // members in this plan embed it as text, so it is checked by key, not by value.
  for (const fact of imported.facts) for (const [key, id] of Object.entries(fact.attrs.ids ?? {})) {
    if (key !== "project" && id.length >= 8) assert.ok(!out.replace(/serviceAccount:\S+/g, "").includes(id), `id ${id.slice(0, 4)}... printed`);
  }
  assert.ok(!stringsIn(jsrDoc()).includes("text"), "the fixture holds no binding value");
  assert.ok(!stringsIn(imported.facts).includes("text"));
});

test("jsr fixture: only mapped attributes and no placeholder credential text", () => {
  assert.ok(!stringsIn(jsrDoc()).some((s) => /dummy/i.test(s)));
  assertMappedKeysOnly(jsrDoc());
});

/**
 * The trimmed document holds no value the mappings do not read. Under the
 * planned values, their markers and the changes, every key is a structural
 * key or a mapped attribute's. In the configuration, an attribute is kept for
 * what it takes from or for being written, so its name may be any; its only
 * values are references, and the constants of the fields a mapping reads from
 * the configuration (and a row's own name, which says where a reference sits).
 * A map is read whole, so the keys in it are the document's own.
 */
function assertMappedKeysOnly(doc) {
  const allowed = new Set([
    "format_version", "errored", "planned_values", "root_module", "resources", "address", "mode", "type",
    "name", "provider_name", "values", "sensitive_values", "resource_changes", "change", "after_unknown",
  ]);
  const constants = new Set(["name"]);
  const wholes = new Set();
  for (const mapping of [CLOUDFLARE_MAPPING, GOOGLE_MAPPING]) {
    for (const entry of Object.values(mapping.types)) {
      const paths = [entry.name, ...(entry.read ?? []), ...(entry.ids ?? []), ...(entry.strings ?? []), ...(entry.maps ?? []), ...(entry.present ?? [])];
      for (const path of paths.filter(Boolean)) path.split(".").forEach((p) => allowed.add(p));
      for (const path of entry.maps ?? []) wholes.add(path.split(".").pop());
      for (const list of entry.lists ?? []) {
        list.path.split(".").forEach((p) => allowed.add(p));
        for (const field of [...(list.read ?? []), ...(list.strings ?? []), ...(list.maps ?? []), ...(list.present ?? [])]) field.split(".").forEach((p) => allowed.add(p));
        for (const field of list.maps ?? []) wholes.add(field.split(".").pop());
      }
      for (const list of entry.configLists ?? []) for (const field of list.fields) constants.add(field.split(".").pop());
    }
  }
  const { configuration, ...rest } = doc;
  const walk = (value, path) => {
    if (Array.isArray(value)) value.forEach((v) => walk(v, path));
    else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) {
        assert.ok(allowed.has(k), `unmapped key ${path}.${k}`);
        if (!wholes.has(k)) walk(v, `${path}.${k}`);
      }
    }
  };
  walk(rest, "$");
  assert.deepEqual(Object.keys(configuration), ["root_module"]);
  const expressions = (value, path, key) => {
    if (Array.isArray(value)) { value.forEach((v) => expressions(v, path, key)); return; }
    assert.ok(value && typeof value === "object", `a value in the configuration at ${path}`);
    for (const [k, v] of Object.entries(value)) {
      if (k === "references") assert.ok(Array.isArray(v) && v.every((r) => typeof r === "string"), `${path}.references`);
      else if (k === "constant_value") assert.ok(constants.has(key), `a constant at ${path}, which no mapping reads`);
      else expressions(v, `${path}.${k}`, k);
    }
  };
  for (const resource of configuration.root_module.resources) {
    assert.deepEqual(Object.keys(resource).sort(), ["address", "expressions", "name", "type"]);
    expressions(resource.expressions, `$.configuration.${resource.address}`, "");
  }
}

/** `expressions` as the configuration of the one resource of a root module has them, once read. */
const read = (expressions) => configurationOf({ root_module: { resources: [{ address: "t.x", expressions }] } })("t.x");

test("a resource's references are the addresses that each attribute names, a resource's or a lookup's, and nothing else", () => {
  const { references } = read({
    attr: { references: [
      "var.x", "local.x", "data.a", "module.m.x", "module.m", "a.b.c", "path.module", "terraform.workspace",
      "google_x.y", "google_x.y", "aws_s3.b[0]", "cloudflare_r2_bucket.modules.name", "cloudflare_r2_bucket.modules",
      "data.google_x.y.urls[0]", "data.google_x.y.urls", "data.google_x.y", "data.google_x.z[0]", "data.var.x",
    ] },
    other: { references: ["var.x"] },
    nothing: {},
    written: { constant_value: "text" },
  });
  assert.deepEqual(references, { attr: ["cloudflare_r2_bucket.modules", "data.google_x.y", "data.var.x", "google_x.y"] });
});

/** A plan whose route/member values are unknown, so only references can relate them. */
function planWith(resources, configuration) {
  return withChanges({
    format_version: "1.2",
    planned_values: {
      root_module: {
        resources: resources.map(([type, name, values]) => ({
          address: `${type}.${name}`, mode: "managed", type, name, provider_name: "p", values, sensitive_values: {},
        })),
      },
    },
    configuration: {
      root_module: {
        resources: Object.entries(configuration).map(([address, expressions]) => ({ address, mode: "managed", expressions })),
      },
    },
  });
}
const SCRIPTS = [["cloudflare_workers_script", "a", { script_name: "alpha" }], ["cloudflare_workers_script", "b", { script_name: "beta" }]];
const routeTarget = (doc) => {
  const { facts, kind } = importFacts(doc);
  return resolveRelations(facts.find((f) => f.type === "cloudflare_workers_route"), facts, kind)[0].to?.address ?? null;
};

test("reference resolution: one candidate resolves; zero or two stay unresolved", () => {
  const route = ["cloudflare_workers_route", "r", { pattern: "x.example.com/*" }];
  const refs = (...a) => ({ "cloudflare_workers_route.r": { script: { references: a } } });
  assert.equal(routeTarget(planWith([...SCRIPTS, route], refs("cloudflare_workers_script.a.script_name", "cloudflare_workers_script.a"))), "cloudflare_workers_script.a");
  assert.equal(routeTarget(planWith([...SCRIPTS, route], refs("var.x"))), null);
  assert.equal(routeTarget(planWith([...SCRIPTS, route], refs("cloudflare_workers_script.a", "cloudflare_workers_script.b"))), null);
  assert.equal(routeTarget(planWith([...SCRIPTS, route], refs("cloudflare_workers_script.gone"))), null);
});

test("reference resolution: value equality wins, and a state document ignores references", () => {
  const route = ["cloudflare_workers_route", "r", { pattern: "x.example.com/*", script: "beta" }];
  const config = { "cloudflare_workers_route.r": { script: { references: ["cloudflare_workers_script.a"] } } };
  assert.equal(routeTarget(planWith([...SCRIPTS, route], config)), "cloudflare_workers_script.b");
  const unknown = ["cloudflare_workers_route", "r", { pattern: "x.example.com/*" }];
  const state = planWith([...SCRIPTS, unknown], config);
  state.values = state.planned_values;
  delete state.planned_values;
  const imported = importFacts(state);
  assert.equal(imported.kind, "state");
  assert.ok(imported.facts.every((f) => !f.attrs.references));
  assert.equal(routeTarget(state), null);
  // And the engine itself refuses references unless told the document is a plan.
  const planFacts = importFacts(planWith([...SCRIPTS, unknown], { "cloudflare_workers_route.r": { script: { references: ["cloudflare_workers_script.a"] } } })).facts;
  const route0 = planFacts.find((f) => f.type === "cloudflare_workers_route");
  assert.equal(resolveRelations(route0, planFacts, "state")[0].to, null);
  assert.equal(resolveRelations(route0, planFacts, "plan")[0].to?.address, "cloudflare_workers_script.a");
});

test("references are kept only for mapped referenceAttrs", () => {
  const route = ["cloudflare_workers_route", "r", { pattern: "x.example.com/*" }];
  const doc = planWith([...SCRIPTS, route], {
    "cloudflare_workers_route.r": { script: { references: ["cloudflare_workers_script.a"] }, pattern: { references: ["cloudflare_dns_record.d"] } },
  });
  const fact = importFacts(doc).facts.find((f) => f.type === "cloudflare_workers_route");
  assert.deepEqual(fact.attrs.references, { script: ["cloudflare_workers_script.a"] });
});

test("mapping validation refuses a referenceAttrs entry that is not in the spec", () => {
  const bad = structuredClone(CLOUDFLARE_MAPPING);
  bad.types.cloudflare_workers_route.referenceAttrs = ["no_such_attribute"];
  assert.throws(() => validateMapping(bad, CLOUDFLARE_SPEC), /unknown attribute "cloudflare_workers_route\.referenceAttrs\.no_such_attribute"/);
  assert.doesNotThrow(() => validateMapping(GOOGLE_MAPPING, GOOGLE_SPEC));
});

test("each mapping is validated against its own spec", () => {
  assert.throws(() => validateMapping(GOOGLE_MAPPING, CLOUDFLARE_SPEC), /unknown resource type "google_/);
  assert.throws(() => validateMapping(CLOUDFLARE_MAPPING, GOOGLE_SPEC), /unknown resource type "cloudflare_/);
});

test("the tracked-file check ignores an inherited git environment", () => {
  // What a pre-push hook looks like from inside: GIT_DIR and GIT_INDEX_FILE
  // name ANOTHER repository. Neither the answer nor that repository's index
  // may depend on them.
  const other = mkdtempSync(join(tmpdir(), "inspect-env-other-"));
  const dir = mkdtempSync(join(tmpdir(), "inspect-env-"));
  try {
    execFileSync("git", ["init", "-q"], { cwd: other, env: GIT_CLEAN });
    writeFileSync(join(other, "state.json"), "{}");
    execFileSync("git", ["add", "state.json"], { cwd: other, env: GIT_CLEAN });
    const hookEnv = { ...process.env, GIT_DIR: join(other, ".git"), GIT_INDEX_FILE: join(other, ".git", "index") };

    // Not in any repository: untracked, although the hook's repository tracks
    // a file of the same name.
    const file = join(dir, "state.json");
    writeFileSync(file, "{}");
    assert.equal(isGitTracked(file, undefined, hookEnv), false);

    // In its own repository and tracked there: tracked, although the hook's
    // repository is a different one.
    execFileSync("git", ["init", "-q"], { cwd: dir, env: GIT_CLEAN });
    const mine = join(dir, "plan.json");
    writeFileSync(mine, "{}");
    execFileSync("git", ["add", "plan.json"], { cwd: dir, env: GIT_CLEAN });
    assert.equal(isGitTracked(mine, undefined, hookEnv), true);

    const index = execFileSync("git", ["ls-files"], { cwd: other, env: GIT_CLEAN, encoding: "utf8" });
    assert.equal(index, "state.json\n", "the other repository's index is unchanged");
    // What is cleared is what git names as local to a repository; a variable
    // of git's that names no repository is kept.
    const cleared = withoutRepositoryVariables({ ...hookEnv, GIT_EDITOR: "true" });
    assert.deepEqual(Object.keys(cleared).filter((k) => repositoryVariables().includes(k)), []);
    assert.equal(cleared.GIT_EDITOR, "true");
  } finally {
    rmSync(other, { recursive: true, force: true });
    rmSync(dir, { recursive: true, force: true });
  }
});

// Issue #308. In STATE, a Cloud Run IAM binding names its service by full
// resource path while the service keeps its short name, so comparing the two
// strings never matched and every invoker edge was missing.
const GOOGLE_STATE_FIXTURE = fileURLToPath(new URL("../../../test/fixtures/terraform/google-state.show.json", import.meta.url));
const googleState = () => JSON.parse(readFileSync(GOOGLE_STATE_FIXTURE, "utf8"));

test("google state: a binding's full resource path joins the service's short name", () => {
  const imported = importFacts(googleState());
  assert.equal(imported.kind, "state");
  const report = buildReport(imported, CLUSTER);
  const callers = (title) => Object.fromEntries(
    sectionOf(report, title).resources.map((r) => [`${r.name}@${r.attrs.location}`, r.access.map((a) => `${a.label} ${a.principal}`)]),
  );
  assert.deepEqual(callers("Cloud Run services"), {
    // Two services share the short name "api": each gets only its own region's binding.
    "api@us-central1": ["invoker allUsers"],
    "api@europe-west1": ["invoker group:ops@example.com"],
    // The v1 binding type spells the same path with a `v1/` prefix.
    "worker@us-central1": ["invoker group:batch@example.com", "invoker user:alice@example.com"],
  });
  // Jobs come from the same mechanism, by mapping data alone. A job that
  // shares a service's short name takes none of the service's bindings.
  assert.deepEqual(callers("Cloud Run jobs"), {
    "nightly@us-central1": ["invoker group:schedulers@example.com"],
    "api@us-central1": ["invoker group:ops@example.com"],
    "orphan@us-central1": [],
  });
  assert.equal(sectionOf(report, "Cloud Run services").resources[0].access[0].public, true);
  const text = renderReport(report);
  assert.match(text, /Cloud Run jobs:\n {2}nightly {2}us-central1\n {4}invoker: group:schedulers@example\.com\n/);
  assert.match(text, / {2}orphan {2}us-central1\n {4}invoker: unknown \(no access row in this document; access rows are non-authoritative\)/);
  assert.ok(!text.includes("mallory"), "a binding on another project's same-named service joins nothing here");
  assert.ok(!text.includes("nobody@"), "a binding on a service outside the document joins nothing");
  assert.equal(text.split("invoker: unknown").length - 1, 1, "only the job with no row says unknown");
  assert.equal(imported.skipped.google_cloud_run_v2_job, undefined, "jobs are read, not skipped");
});

test("google state fixture is synthetic: a reserved project and example.com members only", () => {
  for (const resource of googleState().values.root_module.resources) {
    assert.match(resource.values.project, /^(example|other)-project$/);
    if (resource.values.member && resource.values.member !== "allUsers") assert.match(resource.values.member, /@example\.com$/);
  }
});

test("a relation with alternatives joins on the first target attribute with exactly one candidate", () => {
  const P = "example-project";
  const svc = (tf, name, location, project = P) => ["google_cloud_run_v2_service", tf, { id: `projects/${project}/locations/${location}/services/${name}`, name, location, project }];
  const member = (values) => ["google_cloud_run_v2_service_iam_member", "m", { role: "roles/run.invoker", member: "allUsers", ...values }];
  const v1member = (values) => ["google_cloud_run_service_iam_member", "m", { role: "roles/run.invoker", member: "allUsers", ...values }];
  const target = (resources) => {
    const { facts, kind } = importFacts(docOf(resources));
    const [relation] = resolveRelations(facts.find((f) => f.type.endsWith("_iam_member")), facts, kind);
    return relation.to?.address ?? null;
  };
  const two = [svc("a", "api", "us-central1"), svc("b", "api", "europe-west1")];
  // The target's full identifier: exact, whatever else shares its short name.
  assert.equal(target([...two, member({ name: `projects/${P}/locations/europe-west1/services/api` })]), "google_cloud_run_v2_service.b");
  // The v1 binding's declared prefix is stripped first, and only that prefix.
  assert.equal(target([...two, v1member({ service: `v1/projects/${P}/locations/us-central1/services/api` })]), "google_cloud_run_v2_service.a");
  assert.equal(target([...two, member({ name: `v1/projects/${P}/locations/us-central1/services/api` })]), null);
  // A short name: one service of that name joins, as before.
  assert.equal(target([two[0], member({ name: "api" })]), "google_cloud_run_v2_service.a");
  // Two of that name and the binding does not say which: never picked.
  assert.equal(target([...two, member({ name: "api" })]), null);
  // The binding's own scope attribute says which.
  assert.equal(target([...two, member({ name: "api", location: "europe-west1" })]), "google_cloud_run_v2_service.b");
  // A stated difference in scope drops the only candidate.
  assert.equal(target([two[0], member({ name: "api", project: "other-project" })]), null);
  // An identifier that equals no target attribute is not taken apart and matched by its tail.
  assert.equal(target([two[0], member({ name: "projects/other-project/locations/us-central1/services/api" })]), null);
  assert.equal(target([two[0], member({ name: "locations/us-central1/services/api" })]), null);
});

test("validateMapping checks a relation's alternatives, scope and prefix against the spec", () => {
  const withRelation = (patch) => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    Object.assign(mapping.types.google_cloud_run_v2_service_iam_member.relations[0], patch);
    return mapping;
  };
  validateMapping(withRelation({}), GOOGLE_SPEC);
  assert.throws(() => validateMapping(withRelation({ toAttr: ["id", "nmae"] }), GOOGLE_SPEC), /targets bad attribute: unknown attribute .*nmae/);
  assert.throws(() => validateMapping(withRelation({ toAttr: [] }), GOOGLE_SPEC), /lists no attribute/);
  assert.throws(() => validateMapping(withRelation({ toAttr: ["urls"] }), GOOGLE_SPEC), /not a scalar/);
  assert.throws(() => validateMapping(withRelation({ scope: ["projekt"] }), GOOGLE_SPEC), /unknown attribute .*projekt/);
  // `ingress` is a scalar on the service but does not exist on the binding.
  assert.throws(() => validateMapping(withRelation({ scope: ["ingress"] }), GOOGLE_SPEC), /unknown attribute .*scope ingress/);
  assert.throws(() => validateMapping(withRelation({ scope: [] }), GOOGLE_SPEC), /"scope" must be a non-empty list/);
  assert.throws(() => validateMapping(withRelation({ stripPrefix: "" }), GOOGLE_SPEC), /"stripPrefix" must be a non-empty string/);
});

test("no relation mechanism is specific to one provider", () => {
  // The join options are data any mapping may use. This holds the engine to
  // that: a Cloudflare relation given the same options resolves the same way.
  const mapping = structuredClone(CLOUDFLARE_MAPPING);
  mapping.types.cloudflare_workers_route.relations[0] = {
    attr: "script", toType: "cloudflare_workers_script", toAttr: ["script_name"], scope: ["account_id"], stripPrefix: "x/",
  };
  assert.throws(() => validateMapping(mapping, CLOUDFLARE_SPEC), /unknown attribute .*scope account_id/, "scope is checked on both types for any provider");
  mapping.types.cloudflare_workers_route.relations[0].scope = ["id"];
  validateMapping(mapping, CLOUDFLARE_SPEC);
});

test("report sections come from mapping data: no resource type is named in report.mjs", () => {
  const source = readFileSync(fileURLToPath(new URL("../../lib/facts/report.mjs", import.meta.url)), "utf8");
  for (const type of Object.keys(GOOGLE_MAPPING.types)) assert.ok(!source.includes(type), `report.mjs names ${type}`);
  assert.ok(!/roles\/|allUsers|google_/.test(source), "report.mjs names no role, principal or Google type");
});

test("validateMapping holds report and access blocks to the entry's own read list", () => {
  const patched = (type, patch) => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    Object.assign(mapping.types[type], patch);
    return mapping;
  };
  const SERVICE = "google_cloud_run_v2_service";
  const MEMBER = "google_cloud_run_v2_service_iam_member";
  const access = GOOGLE_MAPPING.types[MEMBER].access;
  assert.throws(() => validateMapping(patched(SERVICE, { report: { section: "X", show: ["etag"] } }), GOOGLE_SPEC), /shows "etag", which is not in its "read" list/);
  assert.throws(() => validateMapping(patched(SERVICE, { report: { show: [] } }), GOOGLE_SPEC), /needs a "section" title/);
  assert.throws(() => validateMapping(patched(SERVICE, { report: { section: "X", show: [], grant: true } }), GOOGLE_SPEC), /unknown key "grant"/);
  assert.throws(() => validateMapping(patched(MEMBER, { access: { ...access, principal: "etag" } }), GOOGLE_SPEC), /principal "etag" is not in its "read" list/);
  assert.throws(() => validateMapping(patched(MEMBER, { access: { ...access, roles: {} } }), GOOGLE_SPEC), /non-empty "roles" table/);
  assert.throws(() => validateMapping(patched(MEMBER, { access: { ...access, publicPrincipals: "allUsers" } }), GOOGLE_SPEC), /must be a list of strings/);
  assert.throws(() => validateMapping(patched(MEMBER, { relations: [] }), GOOGLE_SPEC), /access needs a relation/);
});

test("an access row's role is looked up by own property", () => {
  const { facts, kind } = importFacts(docOf([
    ["google_cloud_run_v2_service", "a", { name: "api", location: "us-central1", project: "example-project" }],
    ["google_cloud_run_v2_service_iam_member", "m", { name: "api", role: "constructor", member: "user:alice@example.com" }],
  ]));
  const report = buildReport({ facts, kind, skipped: {}, formatVersion: "1.0" }, CLUSTER);
  assert.deepEqual(sectionOf(report, "Cloud Run services").resources[0].access, []);
});

// ── nested blocks: what a Cloud Run container is started with ────────────
//
// A service's env, args and ports sit in nested blocks
// (template → containers → env). Read from the rendered document, they are
// where the graph nobody declared is written down.

const RUN = "google_cloud_run_v2_service";
const JOB = "google_cloud_run_v2_job";
const container = (extra = {}) => ({ name: "app", image: "example.com/app:1", ...extra });
const runService = (tf, name, containers, extra = {}) => [RUN, tf, {
  name, location: "us-central1", project: "example-project", ingress: "INGRESS_TRAFFIC_INTERNAL_ONLY",
  uri: `https://${name}-0000000000-uc.a.run.app`, template: [{ containers, vpc_access: [{ egress: "ALL_TRAFFIC" }] }], ...extra,
}];
const runJob = (tf, name, containers) => [JOB, tf, { name, location: "us-central1", project: "example-project", template: [{ template: [{ containers, vpc_access: [{ egress: "ALL_TRAFFIC" }] }] }] }];
const sectionResource = (report, title, name) => sectionOf(report, title).resources.find((r) => r.name === name);
/** What a dial says of a service that is reached from inside its network alone. */
const inside = { attr: "ingress", setting: "INGRESS_TRAFFIC_INTERNAL_ONLY", expose: "cluster" };
/** A service of this configuration's, as a dial to it holds which one it is. */
const cloudRun = (name) => ({ name, region: "us-central1", project: { id: "example-project", number: "" } });

test("nested blocks: containers, env, args and ports are read through lists of lists", () => {
  const { facts } = importFacts(docOf([
    runService("api", "api", [
      container({ args: ["--listen", ":8080"], env: [{ name: "A", value: "1" }, { name: "B", value: "2" }], ports: [{ name: "h2c", container_port: 8080 }] }),
      container({ name: "sidecar", image: "example.com/sidecar:1", command: ["/bin/proxy"], env: [{ name: "C", value: "3" }] }),
    ]),
    runJob("nightly", "nightly", [container({ env: [{ name: "D", value: "4" }] })]),
  ]));
  const [api, nightly] = facts;
  assert.deepEqual(api.attrs.containers, [
    { name: "app", image: "example.com/app:1", args: ["--listen", ":8080"] },
    { name: "sidecar", image: "example.com/sidecar:1", command: ["/bin/proxy"] },
  ]);
  assert.deepEqual(api.attrs.env, [{ name: "A", value: "1" }, { name: "B", value: "2" }, { name: "C", value: "3" }]);
  assert.deepEqual(api.attrs.ports, [{ name: "h2c", container_port: 8080 }]);
  // A job nests its containers one template deeper.
  assert.deepEqual(nightly.attrs.env, [{ name: "D", value: "4" }]);
});

test("nested blocks: a sensitive env value is dropped, and a marker that cannot be trusted withholds the list", () => {
  const doc = docOf([runService("api", "api", [container({ env: [{ name: "TOKEN", value: "s3cret-value" }, { name: "PLAIN", value: "ok" }], args: ["--key", "s3cret-value"] })])]);
  const resource = doc.values.root_module.resources[0];
  // The document marks one env value and the whole args list sensitive.
  resource.sensitive_values = { template: [{ containers: [{ env: [{ value: true }, {}], args: true }] }] };
  let [fact] = importFacts(doc).facts;
  // The row says its value was withheld, not absent: a default never stands in for it.
  assert.deepEqual(fact.attrs.env, [{ name: "TOKEN", "(withheld)": { value: "marked sensitive" } }, { name: "PLAIN", value: "ok" }]);
  assert.equal(Object.hasOwn(fact.attrs.containers[0], "args"), false);
  assert.deepEqual(fact.attrs.containers[0]["(withheld)"], { args: "marked sensitive" });
  assert.ok(!stringsIn(fact).includes("s3cret-value"));
  // A marker list shorter than the rows: the unmarked row is not known to be public.
  resource.sensitive_values = { template: [{ containers: [{ env: [{}] }] }] };
  [fact] = importFacts(doc).facts;
  assert.deepEqual(fact.attrs.env, [{ name: "TOKEN", value: "s3cret-value" }]);
  assert.equal(listWithheld(fact, "env"), "marked sensitive");
  // The whole template marked sensitive: nothing under it is read.
  resource.sensitive_values = { template: true };
  [fact] = importFacts(doc).facts;
  assert.deepEqual([fact.attrs.containers, fact.attrs.env, fact.attrs.ports], [[], [], []]);
  assert.equal(listWithheld(fact, "env"), "marked sensitive");
  assert.ok(!stringsIn(fact).includes("s3cret-value"));
});

test("state: a service that holds another's address in its env or args dials it, and values are never printed", () => {
  const imported = importFacts(docOf([
    runService("workqueue", "workqueue", [container({
      env: [
        { name: "RECONCILER_URL", value: "https://reconciler-0000000000-uc.a.run.app/run?token=s3cret-value" },
        { name: "SELF", value: "https://workqueue-0000000000-uc.a.run.app" },
        { name: "ELSEWHERE", value: "https://api.example.com" },
      ],
      args: ["--datastore", "datastore-0000000000-uc.a.run.app:443"],
    })]),
    runService("reconciler", "reconciler", [container()]),
    runService("datastore", "datastore", [container()]),
    runJob("sweep", "sweep", [container({ env: [{ name: "TARGET", value: "https://datastore-0000000000-uc.a.run.app" }] })]),
  ]));
  const report = buildReport(imported, CLUSTER);
  assert.deepEqual(sectionResource(report, "Cloud Run services", "workqueue").dials, [
    { to: "reconciler", section: "Cloud Run services", by: "address", where: "env RECONCILER_URL", cloudRun: cloudRun("reconciler"), inside },
    { to: "datastore", section: "Cloud Run services", by: "address", where: "args", cloudRun: cloudRun("datastore"), inside },
  ]);
  assert.deepEqual(sectionResource(report, "Cloud Run services", "reconciler").dials, []);
  assert.deepEqual(sectionResource(report, "Cloud Run jobs", "sweep").dials, [
    { to: "datastore", section: "Cloud Run services", by: "address", where: "env TARGET", cloudRun: cloudRun("datastore"), inside },
  ]);
  const text = renderReport(report);
  assert.match(text, / {2}workqueue {2}us-central1 {2}INGRESS_TRAFFIC_INTERNAL_ONLY\n {4}dials: reconciler {2}\(Cloud Run services; env RECONCILER_URL\)\n {4}dials: datastore {2}\(Cloud Run services; args\)\n/);
  assert.ok(!`${text}${JSON.stringify(report)}`.includes("s3cret-value"), "an env value is never printed");
  assert.ok(!`${text}${JSON.stringify(report)}`.includes("run.app"), "an address is used to match and is not printed");
});

test("plan: an address unknown until apply resolves through the configuration's references", () => {
  const doc = docOf([
    // `uri` is computed, so a plan has no value for it; and the env values
    // taken from what is computed are unknown too, so they are absent from the
    // planned values. The plan's changes say which values those are.
    [RUN, "workqueue", { name: "workqueue", location: "us-central1", project: "example-project", template: [{ containers: [container({ env: [{ name: "RECONCILER_URL" }, { name: "DB" }, { name: "BUCKET", value: "uploads" }] })] }] }],
    [RUN, "reconciler", { name: "reconciler", location: "us-central1", project: "example-project", template: [{ containers: [container()] }] }],
    ["google_sql_database_instance", "main", { name: "main", database_version: "POSTGRES_15", region: "us-central1", project: "example-project" }],
    ["cloudflare_r2_bucket", "uploads", { name: "uploads" }],
  ]);
  doc.planned_values = doc.values;
  delete doc.values;
  const [workqueueResource, reconcilerResource, mainResource, bucketResource] = doc.planned_values.root_module.resources;
  doc.resource_changes = [
    changeOf(workqueueResource, { uri: true, template: [{ containers: [{ env: [{ value: true }, { value: true }, {}] }] }] }),
    changeOf(reconcilerResource, { uri: true }),
    changeOf(mainResource, { connection_name: true }),
    changeOf(bucketResource),
  ];
  doc.configuration = { root_module: { resources: [{
    address: `${RUN}.workqueue`, type: RUN, name: "workqueue",
    expressions: { name: { constant_value: "workqueue" }, template: [{ containers: [{ env: [
      { name: { constant_value: "RECONCILER_URL" }, value: { references: [`${RUN}.reconciler.uri`, `${RUN}.reconciler`] } },
      { name: { constant_value: "DB" }, value: { references: ["google_sql_database_instance.main.connection_name", "google_sql_database_instance.main", "var.region"] } },
      // A bucket's mapping gives it no section of the report, and a reference to one is no dial.
      { name: { constant_value: "BUCKET" }, value: { references: ["cloudflare_r2_bucket.uploads.name", "cloudflare_r2_bucket.uploads"] } },
    ] }] }] },
  }] } };
  const imported = importFacts(doc);
  assert.equal(imported.kind, "plan");
  const report = buildReport(imported, CLUSTER);
  assert.deepEqual(sectionResource(report, "Cloud Run services", "workqueue").dials, [
    // In the order the configuration's references sort: by resource address.
    // The row's own constant name says where: the env var, never its value.
    { to: "reconciler", section: "Cloud Run services", by: "configuration", where: "env RECONCILER_URL", cloudRun: cloudRun("reconciler") },
    {
      to: "main", section: "Databases", by: "configuration", where: "env DB",
      instance: { project: "example-project", region: "us-central1", id: "main" }, engine: { version: "POSTGRES_15", appProtocol: "art.postgres", port: 5432 },
    },
  ]);
  assert.match(renderReport(report), / {4}dials: reconciler {2}\(Cloud Run services; referenced by configuration in env RECONCILER_URL\)\n/);
  // The same document read as STATE never uses references.
  doc.values = doc.planned_values;
  delete doc.planned_values;
  assert.deepEqual(sectionResource(buildReport(importFacts(doc), CLUSTER), "Cloud Run services", "workqueue").dials, []);
});

test("an address two resources share resolves to neither", () => {
  const twin = (tf, name) => runService(tf, name, [container()], { uri: "https://shared-0000000000-uc.a.run.app" });
  const imported = importFacts(docOf([
    runService("caller", "caller", [container({ env: [{ name: "URL", value: "https://shared-0000000000-uc.a.run.app" }] })]),
    twin("a", "a"), twin("b", "b"),
  ]));
  assert.deepEqual(sectionResource(buildReport(imported, CLUSTER), "Cloud Run services", "caller").dials, []);
});

test("validateMapping holds dials, address and references to what the entry reads", () => {
  const withReport = (patch) => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    Object.assign(mapping.types[RUN].report, patch);
    return mapping;
  };
  validateMapping(withReport({}), GOOGLE_SPEC);
  assert.throws(() => validateMapping(withReport({ address: "etag" }), GOOGLE_SPEC), /address "etag" is not in its "read" or "strings" list/);
  assert.throws(() => validateMapping(withReport({ address: [] }), GOOGLE_SPEC), /address "" is not in its "read" or "strings" list/);
  assert.throws(() => validateMapping(withReport({ address: ["uri", "etag"] }), GOOGLE_SPEC), /address "uri, etag" is not in its "read" or "strings" list/);
  assert.throws(() => validateMapping(withReport({ dials: [{ list: "volumes", value: "name", prefix: "x" }] }), GOOGLE_SPEC), /needs a "prefix" and a "list" the entry reads/);
  assert.throws(() => validateMapping(withReport({ dials: [{ list: "env", value: "secret", prefix: "env" }] }), GOOGLE_SPEC), /value "secret" is not read from list "env"/);
  assert.throws(() => validateMapping(withReport({ dials: [{ list: "containers", strings: "image", prefix: "x" }] }), GOOGLE_SPEC), /strings "image" is not read from list "containers"/);
  assert.throws(() => validateMapping(withReport({ dials: [{ list: "env", prefix: "env" }] }), GOOGLE_SPEC), /needs exactly one of "value" or "strings"/);
  assert.throws(() => validateMapping(withReport({ references: ["ingress"] }), GOOGLE_SPEC), /references "ingress", which is not in its "referenceAttrs"/);
  assert.throws(() => validateMapping(withReport({ dialled: true }), GOOGLE_SPEC), /dialled may be false alone: a resource is dialled unless its entry says it is not/);
  // A list of strings must really be one in the provider's schema.
  const mapping = structuredClone(GOOGLE_MAPPING);
  mapping.types[RUN].lists[0].strings = ["image"];
  assert.throws(() => validateMapping(mapping, GOOGLE_SPEC), /template\.containers\.image" is not a list of strings/);
});

// A plan document written by the real tool: `tofu plan` + `tofu show -json` on
// test/fixtures/terraform/google-plan.tf, offline, with a placeholder token,
// then trimmed. The hand-built documents above say what the reader does; this
// says the real document has the shape they assume.
const GOOGLE_PLAN_FIXTURE = fileURLToPath(new URL("../../../test/fixtures/terraform/google-plan.show.json", import.meta.url));
const googlePlan = () => JSON.parse(readFileSync(GOOGLE_PLAN_FIXTURE, "utf8"));

test("real plan: edges come from the configuration, by env var name, with the env values withheld", () => {
  const imported = importFacts(googlePlan());
  assert.equal(imported.kind, "plan");
  const report = buildReport(imported, CLUSTER);
  const workqueue = sectionResource(report, "Cloud Run services", "workqueue");
  // One env value in this container is sensitive, and Terraform marks the
  // whole env SET sensitive for it. So no env row is read at all...
  assert.deepEqual(workqueue.withheld, ["env"]);
  // ...and the edge is still found, from what the configuration references.
  assert.deepEqual(workqueue.dials, [{ to: "reconciler", section: "Cloud Run services", by: "configuration", where: "env RECONCILER_URL", cloudRun: cloudRun("reconciler"), inside }]);
  assert.deepEqual(sectionResource(report, "Cloud Run jobs", "sweep").dials, [
    { to: "reconciler", section: "Cloud Run services", by: "configuration", where: "env TARGET", cloudRun: cloudRun("reconciler"), inside },
  ]);
  // The invoker row names the service by a reference that is known at plan time.
  assert.deepEqual(sectionResource(report, "Cloud Run services", "reconciler").access.map((a) => a.principal), [
    "serviceAccount:workqueue@example-project.iam.gserviceaccount.com",
  ]);
  const text = renderReport(report);
  // Its ports and resources are not configured, so the plan knows them only
  // after apply: Cloud Run sets them. sweep's env takes a value from
  // reconciler's address, which is known only after apply too. None is read
  // as absent.
  assert.deepEqual(workqueue.knownAfterApply, ["ports", "resources"]);
  assert.deepEqual(sectionResource(report, "Cloud Run jobs", "sweep").knownAfterApply, ["env", "resources"]);
  assert.match(text, / {2}workqueue {2}us-central1 {2}INGRESS_TRAFFIC_INTERNAL_ONLY\n {4}env: withheld \(the document marks it sensitive, so it was not read\)\n {4}ports: withheld \(the plan knows it only after apply, so it was not read\)\n {4}resources: withheld \(the plan knows it only after apply, so it was not read\)\n {4}dials: reconciler/);
  assert.match(text, / {2}sweep {2}us-central1\n {4}env: withheld \(the plan knows it only after apply, so it was not read\)\n {4}resources: withheld \(the plan knows it only after apply, so it was not read\)\n {4}dials: reconciler/);
  // The fixture does hold the sensitive value, as a real plan does. It is never read.
  assert.ok(stringsIn(googlePlan()).some((s) => s.includes("FIXTURE-SENSITIVE-VALUE")));
  assert.ok(!`${text}${JSON.stringify(report)}${JSON.stringify(imported.facts)}`.includes("FIXTURE-SENSITIVE-VALUE"));
});

// ── a hand-written cluster.toml beside what the plan implies ─────────────
//
// A bundle and a resource are the same thing when they have the same name.
// Each declared connection is then evidenced, or unknown; each edge the plan
// implies from a declared bundle is declared, or undeclared.

const connection = (from, name, to, env = "local") => ({ from, name, appProtocol: "art.http", targets: [{ env, bundle: to, port: "http" }] });
const PORTS = [{ name: "http", port: 80, appProtocol: "art.http", expose: "cluster" }];
const handWritten = (bundles, connections) => ({ bundles: bundles.map((name) => ({ name, ports: PORTS })), connections });
const connectionFindings = (report) => report.findings.filter((f) => f.connection || f.dial);

test("declared connections: evidenced, unknown, and a bundle the plan does not have", () => {
  const cluster = handWritten(["workqueue", "reconciler", "retired"], [
    connection("workqueue", "reconcile", "reconciler"),
    connection("reconciler", "callback", "workqueue"),
    connection("workqueue", "legacy", "retired"),
  ]);
  const report = buildReport(importFacts(googlePlan()), cluster);
  assert.deepEqual(connectionFindings(report), [
    { kind: "evidenced", connection: { from: "workqueue", name: "reconcile", to: "reconciler", env: "local" },
      dial: { section: "Cloud Run services", by: "configuration", where: "env RECONCILER_URL" } },
    { kind: "unknown", connection: { from: "reconciler", name: "callback", to: "workqueue", env: "local" },
      reason: 'nothing "reconciler" is started with names "workqueue" in these inputs' },
    { kind: "unknown", connection: { from: "workqueue", name: "legacy", to: "retired", env: "local" },
      reason: 'no workload named "retired" in these inputs' },
  ]);
  // The job is in the plan and nobody added it to cluster.toml.
  assert.deepEqual(report.unlisted, [{ name: "sweep", section: "Cloud Run jobs" }]);
  const text = renderReport(report);
  assert.match(text, /Declared connections \(cluster\.toml\):\n {2}workqueue → reconciler {2}as reconcile {2}\(env local\)\n/);
  assert.match(text, /In these inputs, with no bundle in cluster\.toml:\n {2}sweep {2}\(Cloud Run jobs\)\n/);
  assert.match(text, / {2}evidenced {3}workqueue → reconciler \(connection "reconcile", env local\): referenced by configuration in env RECONCILER_URL\n/);
  assert.match(text, / {2}unknown {5}workqueue → retired \(connection "legacy", env local\): no workload named "retired" in these inputs\n/);
});

test("an edge the plan implies from a declared bundle, with no connection for it, is undeclared", () => {
  const report = buildReport(importFacts(googlePlan()), handWritten(["workqueue", "reconciler", "sweep"], []));
  assert.deepEqual(connectionFindings(report), [
    { kind: "undeclared", from: "workqueue", dial: { to: "reconciler", section: "Cloud Run services", by: "configuration", where: "env RECONCILER_URL" }, reason: "declares no such connection" },
    { kind: "undeclared", from: "sweep", dial: { to: "reconciler", section: "Cloud Run services", by: "configuration", where: "env TARGET" }, reason: "declares no such connection" },
  ]);
  assert.match(renderReport(report), / {2}undeclared {2}workqueue dials reconciler \(Cloud Run services; referenced by configuration in env RECONCILER_URL\), and cluster\.toml declares no such connection\n/);
  // The target is not a bundle at all: said differently, and still not adopted.
  const noTarget = buildReport(importFacts(googlePlan()), handWritten(["workqueue"], []));
  assert.deepEqual(connectionFindings(noTarget).map((f) => f.reason), ['has no bundle named "reconciler"']);
  // A source that is not a bundle is not a finding. It is listed as unlisted.
  assert.deepEqual(noTarget.unlisted.map((r) => r.name), ["reconciler", "sweep"]);
});

test("--env narrows the comparison to one environment's targets", () => {
  const cluster = handWritten(["workqueue", "reconciler", "workqueue-shadow"], [{
    from: "workqueue", name: "reconcile", appProtocol: "art.http",
    targets: [{ env: "local", bundle: "reconciler", port: "http" }, { env: "staging", bundle: "workqueue-shadow", port: "http" }],
  }]);
  const all = buildReport(importFacts(googlePlan()), cluster);
  assert.deepEqual(connectionFindings(all).map((f) => `${f.kind} ${f.connection.env}`), ["evidenced local", "unknown staging"]);
  const local = buildReport(importFacts(googlePlan()), cluster, { env: "local" });
  assert.deepEqual(connectionFindings(local).map((f) => `${f.kind} ${f.connection.env}`), ["evidenced local"]);
  // In staging the plan's edge to reconciler is not what cluster.toml declares.
  const staging = buildReport(importFacts(googlePlan()), cluster, { env: "staging" });
  assert.deepEqual(connectionFindings(staging).map((f) => f.kind), ["unknown", "undeclared"]);
});

test("a connection whose source's env was withheld says so, and without a cluster.toml nothing is compared", () => {
  // Read as STATE, the configuration is not used, and workqueue's env is withheld.
  const doc = googlePlan();
  doc.values = doc.planned_values;
  delete doc.planned_values;
  const report = buildReport(importFacts(doc), handWritten(["workqueue", "reconciler"], [connection("workqueue", "reconcile", "reconciler")]));
  assert.deepEqual(connectionFindings(report).map((f) => f.reason), [
    'nothing "workqueue" is started with names "reconciler" in these inputs; its env is marked sensitive and was not read',
  ]);
  const bare = buildReport(importFacts(googlePlan()), undefined);
  assert.deepEqual([bare.declaredConnections, bare.unlisted, connectionFindings(bare)], [[], [], []]);
});

test("inspect --env is passed through, and a hand-written cluster.toml is compared on the real CLI path", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inspect-connections-"));
  try {
    cpSync(GOOGLE_PLAN_FIXTURE, join(dir, "plan.json"));
    const bundle = (name) => `[[bundles]]\nname = "${name}"\nkind = "external"\ntier = "cluster"\n\n[bundles.external]\nimage = "example.com/${name}:1"\n\n[[bundles.ports]]\nname = "http"\nport = 80\nappProtocol = "art.http"\nexpose = "cluster"\n\n[[bundles.placements]]\nenv = "local"\nkind = "knative"\nmanifest = "${name}.yaml"\n\n`;
    writeFileSync(join(dir, "cluster.toml"),
      `[metadata]\nname = "fixture"\nversion = "0.0.1"\n\n${bundle("workqueue")}${bundle("reconciler")}` +
      `[[connections]]\nfrom = "workqueue"\nname = "reconcile"\nappProtocol = "art.http"\n\n[[connections.targets]]\nenv = "local"\nbundle = "reconciler"\nport = "http"\n`);
    const lines = [];
    const code = await inspectMain(["--terraform", join(dir, "plan.json"), "--dir", dir, "--env", "local"], { log: (l) => lines.push(l), errLog: (l) => lines.push(l), isGitTracked: () => false });
    assert.equal(code, 0, lines.join("\n"));
    assert.match(lines.join("\n"), / {2}evidenced {3}workqueue → reconciler \(connection "reconcile", env local\): referenced by configuration in env RECONCILER_URL\n/);
    assert.match(lines.join("\n"), /In these inputs, with no bundle in cluster\.toml:\n {2}sweep {2}\(Cloud Run jobs\)\n/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Drafting a cluster.toml from a plan (ADR-0074 §5.2) ──────────────────────

const draftOf = (doc, options = { env: "prod", name: "fixture" }) => draftCluster(importFacts(doc), options);

test("a draft from the real plan parses, and compared with that plan every edge is evidenced", async () => {
  const draft = draftOf(googlePlan());
  // The loop the draft exists for: what it writes is a cluster.toml the parser
  // accepts, and checking it against the same inputs leaves nothing over.
  const cluster = await parseTomlToCluster(draft.toml);
  assert.deepEqual(cluster.bundles.map((b) => b.name).sort(), ["reconciler", "sweep", "workqueue"]);
  const report = buildReport(importFacts(googlePlan()), cluster, { env: "prod" });
  assert.deepEqual(report.unlisted, []);
  assert.deepEqual(connectionFindings(report).map((f) => f.kind), ["evidenced", "evidenced"]);
  assert.equal(draft.bundles, 3);
  assert.equal(draft.connections, 2);
});

test("a draft of each recorded document is taken by the parser, its document contradicts nothing of it, and a call it has no connection for is in its notes", async () => {
  assert.ok(RECORDED.length >= 20, `found ${RECORDED.length}`);
  for (const file of RECORDED) {
    const doc = JSON.parse(readFileSync(join(CHECKOUT, file), "utf8"));
    const { toml, notes } = draftOf(doc);
    const { findings } = buildReport(importFacts(doc), await parseTomlToCluster(toml), { env: "prod" });
    assert.deepEqual(findings.filter((f) => f.kind === "contradicted"), [], file);
    for (const { from, dial } of findings.filter((f) => f.kind === "undeclared" && f.dial)) {
      const how = dial.by === "address" ? dial.where : `referenced by configuration in ${dial.where}`;
      assert.ok(notes.some((note) => note.startsWith(`${from} → `) && note.includes(` (${how}) is not drafted: `)), `${file}: "${from}", ${how}\n${notes.join("\n")}`);
    }
  }
});

test("a drafted bundle carries what was read: image, port, wire and the placement the mapping names", async () => {
  const cluster = await parseTomlToCluster(draftOf(googlePlan()).toml);
  const reconciler = cluster.bundles.find((b) => b.name === "reconciler");
  assert.equal(reconciler.kind.external.image, "example.com/reconciler:1");
  assert.deepEqual(reconciler.ports.map((p) => [p.name, p.port, p.appProtocol]), [["h2c", 8080, "art.http2"]]);
  assert.deepEqual(reconciler.placements.map((p) => [p.env, p.kind]), [["prod", "cloudRun"]]);
  // A job listens on nothing, so it has no port and can only be a source.
  assert.deepEqual(cluster.bundles.find((b) => b.name === "sweep").ports, []);
  assert.deepEqual(cluster.connections.map((c) => [c.from, c.targets[0].bundle, c.targets[0].port, c.minStrength]),
    [["workqueue", "reconciler", "h2c", ""], ["sweep", "reconciler", "h2c", ""]]);
});

test("a draft says what the inputs did not show, and never prints a value", () => {
  const draft = draftOf(googlePlan());
  // workqueue takes one value from a variable, and it configures no port, so
  // the plan knows its ports only after apply: Cloud Run sets them.
  assert.ok(draft.notes.some((n) => n === '"workqueue": env API_TOKEN is not drafted: its value is taken from var.api_token, and these inputs do not show it'));
  assert.ok(draft.notes.some((n) => /^"workqueue": the plan knows its ports only after apply\. Where its configuration sets none, the provider does, and 8080 \("http1"\) is this provider's default: it was assumed, not read\. A `dynamic` ports block/.test(n)), draft.notes.join("\n"));
  assert.ok(!draft.toml.includes("FIXTURE-SENSITIVE-VALUE"));
  assert.match(draft.toml, /^# DRAFT\. Written by `cloister inspect --draft` from a rendered plan\./);
});

test("a draft's header has each of its notes, and says once what holds of several bundles, with the name of each", () => {
  const listed = ({ toml }) => toml.split("\n").filter((line) => line.startsWith("#   - ")).map((line) => line.slice("#   - ".length));
  assert.equal(listed(draftOf(googlePlan()))[0], '"reconciler", "workqueue", and "sweep", each: its cpu limit and memory limit are known only after apply and were not read, so neither is drafted');
  for (const file of RECORDED) {
    const draft = draftOf(JSON.parse(readFileSync(join(CHECKOUT, file), "utf8")));
    const lines = listed(draft);
    const notes = draft.notes.map((note) => /^(?:"(?<of>[^"]+)": )?(?<text>.*)$/.exec(note).groups);
    assert.equal(lines.length, new Set(notes.map(({ text }) => text)).size, file);
    for (const { of, text } of notes) {
      const [line, ...more] = lines.filter((one) => one === text || one.endsWith(`: ${text}`));
      assert.deepEqual(more, [], `${file}: ${text}`);
      assert.ok(of === undefined ? line === text : line.slice(0, -text.length).includes(`"${of}"`), `${file}: ${of}: ${text}`);
    }
  }
  // Two ports that repeat another are the same note twice, of one bundle.
  const doc = JSON.parse(readFileSync(join(CHECKOUT, "test/fixtures/terraform/kubernetes-plan.show.json"), "utf8"));
  const server = doc.planned_values.root_module.resources.find(({ type, values }) => type.startsWith("kubernetes_deployment") && values.metadata[0].name === "server");
  for (const given of [server.values, server.sensitive_values, doc.resource_changes.find(({ address }) => address === server.address).change.after_unknown]) {
    const [container] = given.spec[0].template[0].spec[0].container;
    container.port = [0, 1, 2].map(() => container.port[0]);
  }
  const repeated = draftOf(doc);
  const REPEATS = '"server": port 8080 ("http") repeats a name or number already drafted; it is not drafted';
  assert.deepEqual([repeated.notes, listed(repeated)].map((all) => all.filter((note) => note.includes("repeats")).length), [2, 1]);
  assert.ok(listed(repeated).includes(REPEATS));
});

test("an edge to something that is not a workload is noted, not drafted", () => {
  const doc = googlePlan();
  // Point sweep's reference at a resource the draft does not make a bundle of.
  const resources = doc.planned_values.root_module.resources;
  resources.push({ address: "google_cloud_tasks_queue.ledger", mode: "managed", type: "google_cloud_tasks_queue", name: "ledger", values: { name: "ledger", location: "us-central1" }, sensitive_values: {} });
  const sweep = doc.configuration.root_module.resources.find((r) => r.address === "google_cloud_run_v2_job.sweep");
  const text = JSON.stringify(sweep).replaceAll("google_cloud_run_v2_service.reconciler", "google_cloud_tasks_queue.ledger");
  Object.assign(sweep, JSON.parse(text));
  doc.configuration.root_module.resources.push({ address: "google_cloud_tasks_queue.ledger", mode: "managed", type: "google_cloud_tasks_queue", name: "ledger", expressions: {} });
  const draft = draftOf(withChanges(doc));
  assert.ok(draft.notes.some((n) => /^sweep → ledger \(.*\) is not drafted: "ledger" \(Queues\) is not a drafted bundle, which its target would be$/.test(n)), draft.notes.join("\n"));
  assert.equal(draft.connections, 1);
});

test("two workloads with one name are both left out, by name", () => {
  const doc = googlePlan();
  const job = doc.planned_values.root_module.resources.find((r) => r.address === "google_cloud_run_v2_job.sweep");
  job.values.name = "reconciler";
  const draft = draftOf(doc);
  assert.ok(draft.notes.some((n) => /^"reconciler" is the name of 2 workloads \(.*\); none is drafted/.test(n)), draft.notes.join("\n"));
  assert.ok(!/name = "reconciler"/.test(draft.toml));
});

test("inspect --draft prints the draft and writes nothing; it needs --terraform and --env", async () => {
  const dir = mkdtempSync(join(tmpdir(), "inspect-draft-"));
  try {
    cpSync(GOOGLE_PLAN_FIXTURE, join(dir, "plan.json"));
    const run = async (args) => {
      const lines = [];
      const code = await inspectMain(args, { log: (l) => lines.push(l), errLog: (l) => lines.push(l), isGitTracked: () => false });
      return { code, text: lines.join("\n") };
    };
    const ok = await run(["--terraform", join(dir, "plan.json"), "--draft", "--env", "prod", "--name", "fixture"]);
    assert.equal(ok.code, 0, ok.text);
    await parseTomlToCluster(ok.text);
    assert.deepEqual(readdirSync(dir), ["plan.json"]);
    assert.match((await run(["--terraform", join(dir, "plan.json"), "--draft"])).text, /--draft needs --env <name>/);
    assert.match((await run(["--wrangler", "x.toml", "--draft", "--env", "prod"])).text, /--draft needs --terraform <file>/);
    assert.match((await run(["--terraform", join(dir, "plan.json"), "--draft", "--env", "prod", "--json"])).text, /cannot be combined with --json/);
    assert.match((await run(["--terraform", join(dir, "plan.json"), "--name", "x"])).text, /--name is only used with --draft/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a mapping's bundle block is held to what the entry reads and to forwarded kinds", () => {
  const withBundle = (edit) => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    edit(mapping.types.google_cloud_run_v2_service.report.bundle);
    return () => validateMapping(mapping, GOOGLE_SPEC);
  };
  withBundle(() => {})();
  assert.throws(withBundle((b) => { b.placement = "microvm"; }), /bundle needs a "placement" that is one of kubernetes, knative, cloudRun/);
  assert.throws(withBundle((b) => { b.image.value = "digest"; }), /bundle image value "digest" is not read from list "containers"/);
  assert.throws(withBundle((b) => { b.wires.http1 = "http"; }), /bundle wires "http1": appProtocol /);
  assert.throws(withBundle((b) => { b.ports.default.name = "tcp"; }), /ports default needs a "port" number and a "name" that is one of its wires/);
  assert.throws(withBundle((b) => { b.extra = 1; }), /bundle has unknown key "extra"/);
});

test("a draft carries what a workload is started with, each env value as what it is", async () => {
  const cluster = await parseTomlToCluster(draftOf(googlePlan()).toml);
  const external = (name) => cluster.bundles.find((b) => b.name === name).kind.external;
  // Read from the configuration: the provider marks this whole env block
  // sensitive in the planned values, because one element of it is.
  assert.deepEqual(external("workqueue").env.map((e) => [e.name, e.value, e.connection, e.secret, e.secretKey]), [
    ["RECONCILER_URL", "", "reconciler", "", ""],
    ["LOG_LEVEL", "info", "", "", ""],
    ["DB_PASSWORD", "", "", "db-password", "latest"],
  ]);
  assert.deepEqual(external("workqueue").args, ["--workers", "4"]);
  assert.equal(external("sweep").runs, "job");
  assert.equal(external("reconciler").runs, "");
  // The printed report never carries what a workload is started with.
  const report = JSON.stringify(buildReport(importFacts(googlePlan()), undefined));
  assert.ok(!report.includes('"run"') && !report.includes("--workers") && !report.includes("LOG_LEVEL"));
});

test("--local adds a kubernetes placement and a target for a second environment", async () => {
  const cluster = await parseTomlToCluster(draftOf(googlePlan(), { env: "prod", local: "local" }).toml);
  assert.deepEqual(cluster.bundles.map((b) => b.placements.map((p) => [p.env, p.kind, p.manifest])),
    ["reconciler", "workqueue", "sweep"].map((n) => [["prod", "cloudRun", ""], ["local", "kubernetes", `${n}.yaml`]]));
  assert.deepEqual(cluster.connections.map((c) => c.targets.map((t) => t.env)), [["prod", "local"], ["prod", "local"]]);
  assert.throws(() => draftOf(googlePlan(), { env: "prod", local: "prod" }), /--local and --env are both "prod"/);
});

test("configuredRows reads constants and what a value is taken from, never a planned value", () => {
  const expressions = { template: [{ containers: [{ env: [
    { name: { constant_value: "A" }, value: { constant_value: "x" } },
    { name: { constant_value: "B" }, value: { references: ["t.n.attr", "t.n", "var.v"] } },
    { name: { constant_value: "C" }, value_source: [{ secret_key_ref: [{ secret: { constant_value: "s" } }] }] },
    { name: { constant_value: "D" }, value: { constant_value: ["not", "a", "scalar"] } },
  ] }] }] };
  assert.deepEqual(configuredRows(read(expressions).expressions, "template.containers.env", ["name", "value", "value_source.secret_key_ref.secret"]), [
    { name: { constant: "A" }, value: { constant: "x" } },
    { name: { constant: "B" }, value: { references: ["t.n"], unresolved: ["var.v"] } },
    { name: { constant: "C" }, "value_source.secret_key_ref.secret": { constant: "s" } },
    { name: { constant: "D" } },
  ]);
  assert.deepEqual(configuredRows({}, "template.containers.env", ["name"]), []);
});

test("the mapping's configured fields and run keys are held to the provider spec", () => {
  const edited = (edit) => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    edit(mapping.types.google_cloud_run_v2_service);
    return () => validateMapping(mapping, GOOGLE_SPEC);
  };
  edited(() => {})();
  assert.throws(edited((e) => { e.configLists[0].fields.push("nope"); }), /unknown attribute "google_cloud_run_v2_service\.template\.containers\.env\.nope"/);
  assert.throws(edited((e) => { e.report.bundle.runs = "daemon"; }), /"runs" must be "service" or "job"/);
  assert.throws(edited((e) => { e.report.bundle.env.value = "other"; }), /env value "other" is not a field of configured list "env"/);
  assert.throws(edited((e) => { e.report.bundle.args.strings = "image"; }), /bundle args needs a "list" the entry reads and a "strings" attribute/);
});

// ── expose beside what the plan says about reaching a workload (ADR-0074) ────

const exposureFindings = (report) => report.findings.filter((f) => f.exposure).map((f) => [f.kind, f.exposure.bundle, f.exposure.port, f.exposure.expose, f.setting ?? f.reason]);
const withIngress = (name, ingress) => {
  const doc = googlePlan();
  const service = doc.planned_values.root_module.resources.find((r) => r.address === `google_cloud_run_v2_service.${name}`);
  if (ingress === undefined) delete service.values.ingress;
  else service.values.ingress = ingress;
  return doc;
};
const draftedCluster = async (doc = googlePlan()) => parseTomlToCluster(draftOf(doc).toml);

test("a port's expose is evidenced when the plan agrees about reaching it from outside", async () => {
  const report = buildReport(importFacts(googlePlan()), await draftedCluster(), { env: "prod" });
  assert.deepEqual(exposureFindings(report), [
    ["evidenced", "reconciler", "h2c", "cluster", "ingress INGRESS_TRAFFIC_INTERNAL_ONLY"],
    ["evidenced", "workqueue", "http1", "cluster", "ingress INGRESS_TRAFFIC_INTERNAL_ONLY"],
  ]);
  assert.match(renderReport(report), / {2}evidenced {3}reconciler port "h2c" expose = "cluster": ingress INGRESS_TRAFFIC_INTERNAL_ONLY\n/);
});

test("expose is contradicted when cluster.toml says internal and the plan can be reached from outside, and the other way round", async () => {
  // cluster.toml was drafted from an internal-only plan; the plan then opens up.
  const internal = await draftedCluster();
  const open = buildReport(importFacts(withIngress("reconciler", "INGRESS_TRAFFIC_ALL")), internal, { env: "prod" });
  assert.deepEqual(exposureFindings(open)[0], ["contradicted", "reconciler", "h2c", "cluster", "its ingress is INGRESS_TRAFFIC_ALL, so it can be reached from outside"]);
  assert.match(renderReport(open), / {2}contradicted reconciler port "h2c" expose = "cluster": its ingress is INGRESS_TRAFFIC_ALL, so it can be reached from outside\n/);
  // Through a load balancer only: whether one fronts it is not in what cloister reads, so it is unknown, and the mapping says why.
  const balanced = buildReport(importFacts(withIngress("reconciler", "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER")), internal, { env: "prod" });
  assert.deepEqual(exposureFindings(balanced)[0], [
    "unknown", "reconciler", "h2c", "cluster",
    "its ingress is INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER: it is reached from outside only through an external load balancer, and cloister reads no load balancer",
  ]);
  // And a cluster.toml that says edge, against a plan that is internal only.
  const edge = await draftedCluster(withIngress("reconciler", "INGRESS_TRAFFIC_ALL"));
  const report = buildReport(importFacts(googlePlan()), edge, { env: "prod" });
  assert.deepEqual(exposureFindings(report)[0], ["contradicted", "reconciler", "h2c", "edge", "its ingress is INGRESS_TRAFFIC_INTERNAL_ONLY, so it cannot be reached from outside"]);
});

test("expose is unknown, never assumed, when the plan does not state the setting or states one the mapping does not sort", async () => {
  const internal = await draftedCluster();
  const absent = buildReport(importFacts(withIngress("reconciler", undefined)), internal, { env: "prod" });
  assert.deepEqual(exposureFindings(absent)[0], ["unknown", "reconciler", "h2c", "cluster", "these inputs do not state its ingress"]);
  const novel = buildReport(importFacts(withIngress("reconciler", "INGRESS_TRAFFIC_SOMETHING_NEW")), internal, { env: "prod" });
  assert.deepEqual(exposureFindings(novel)[0], ["unknown", "reconciler", "h2c", "cluster", "its ingress is INGRESS_TRAFFIC_SOMETHING_NEW, which the mapping does not sort"]);
});

test("a draft takes expose from the plan, and says so when that is edge or unknown", async () => {
  const exposeOf = (cluster, name) => cluster.bundles.find((b) => b.name === name).ports[0].expose;
  const open = draftOf(withIngress("reconciler", "INGRESS_TRAFFIC_ALL"));
  assert.equal(exposeOf(await parseTomlToCluster(open.toml), "reconciler"), "edge");
  assert.ok(open.notes.some((n) => /^"reconciler": its ingress is INGRESS_TRAFFIC_ALL, so it can be reached from outside and is drafted expose = "edge"/.test(n)));
  const unstated = draftOf(withIngress("reconciler", undefined));
  assert.equal(exposeOf(await parseTomlToCluster(unstated.toml), "reconciler"), "cluster");
  assert.ok(unstated.notes.some((n) => /^"reconciler": these inputs do not state its ingress, so whether it can be reached from outside is unknown\. It is drafted expose = "cluster": check it/.test(n)));
  // Internal only: drafted cluster, with nothing to say.
  assert.ok(!draftOf(googlePlan()).notes.some((n) => /ingress/.test(n)));
});

test("a mapping's exposure block names a read attribute and sorts each value once", () => {
  const edited = (edit) => {
    const mapping = structuredClone(GOOGLE_MAPPING);
    edit(mapping.types.google_cloud_run_v2_service.report.bundle.exposure);
    return () => validateMapping(mapping, GOOGLE_SPEC);
  };
  edited(() => {})();
  assert.throws(edited((e) => { e.attr = "uri_scheme"; }), /exposure needs an "attr" that is in the entry's "read" list/);
  // A value may mean only one of the two (a label that can only make a service
  // cluster-local), but a list must be a list, and some value must be sorted.
  assert.doesNotThrow(edited((e) => { e.edge = []; }));
  assert.throws(edited((e) => { e.edge = "INGRESS_TRAFFIC_ALL"; }), /exposure needs "edge" to be a list of values/);
  assert.throws(edited((e) => { e.edge = []; e.cluster = []; }), /exposure sorts no value as "cluster" or "edge"/);
  assert.throws(edited((e) => { e.key = "visibility"; }), /exposure with a "key" needs an "attr" that is one of the entry's "maps"/);
  assert.throws(edited((e) => { e.edge.push("INGRESS_TRAFFIC_INTERNAL_ONLY"); }), /exposure lists one value as both "cluster" and "edge"/);
  assert.throws(edited((e) => { e.other = 1; }), /exposure has unknown key "other"/);
});

test("with --env, expose is compared as that environment's placement declares it", async () => {
  const open = withIngress("reconciler", "INGRESS_TRAFFIC_ALL");
  const cluster = await parseTomlToCluster(draftOf(open, { env: "prod", local: "local" }).toml);
  // prod: edge, as the plan says. local: the placement row makes it cluster.
  const prod = buildReport(importFacts(open), cluster, { env: "prod" });
  assert.deepEqual(exposureFindings(prod)[0], ["evidenced", "reconciler", "h2c", "edge", "ingress INGRESS_TRAFFIC_ALL"]);
  const local = buildReport(importFacts(open), cluster, { env: "local" });
  assert.deepEqual(exposureFindings(local)[0], ["contradicted", "reconciler", "h2c", "cluster", "its ingress is INGRESS_TRAFFIC_ALL, so it can be reached from outside"]);
});
