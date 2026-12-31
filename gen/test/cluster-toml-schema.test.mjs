// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The published JSON Schema for cluster.toml (schema/cluster.toml.schema.json).
//
// A schema nobody checks drifts from the parser the day after it ships, and a
// schema that accepts everything is worse than none. So this holds it three
// ways: the committed file is what the generator produces; every cluster.toml
// in the tree, and everything cloister's own writer emits, validates; and a
// file the parser refuses for its shape is refused here too.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, posix, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

import { buildTomlSchema, renderSchema, SCHEMA_ID, SCHEMA_PATH, SOURCE_PATH } from "../cluster-toml-schema.mjs";
import { validate } from "../../cli/lib/runtime/json-schema-subset.mjs";
import { parseTomlToCluster } from "../../cli/lib/cluster/toml-to-cluster.mjs";
import { WITHHELD } from "../../cli/lib/cluster/withheld-fields.mjs";
import { clusterToToml } from "../../cli/lib/cluster/cluster-to-toml.mjs";
import { undeclared } from "../../cli/lib/cluster/toml-schema.mjs";
import { TOML_DERIVED } from "../../cli/lib/cluster/toml-shape.mjs";
import { readImports } from "../../lint/lib/script-imports.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const ADR_DIR = resolve(ROOT, "docs/adr");
const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
const errorsFor = (toml) => validate(parseToml(toml), schema);
const tracked = execFileSync("git", ["-C", ROOT, "ls-files", "*cluster.toml"], { encoding: "utf8" }).trim().split("\n").filter(Boolean);

test("the committed schema is exactly what the generator produces", async () => {
  assert.equal(readFileSync(SCHEMA_PATH, "utf8"), renderSchema(await buildTomlSchema()), "run `task schemas`");
  assert.equal(schema.$id, SCHEMA_ID);
});

test("every cluster.toml in the tree validates, and so does what the writer emits for it", async () => {
  assert.ok(tracked.length >= 5, "the tree has cluster.toml files to check");
  assert.ok(tracked.includes("cluster.toml"), "the root cluster.toml is among them");
  for (const file of tracked) {
    const text = readFileSync(join(ROOT, file), "utf8");
    assert.deepEqual(errorsFor(text), [], file);
    // The writer's output is the canonical spelling of every field it knows.
    assert.deepEqual(errorsFor(clusterToToml(await parseTomlToCluster(text))), [], `${file} (written back)`);
  }
});

// A small file, which each case below changes in one place.
const BASE = `
[metadata]
name = "schema-fixture"
version = "0.0.1"

[[bundles]]
name = "mache"
kind = "external"
tier = "cluster"

[bundles.external]
image = "example.com/mache:1"

[bundles.external.limits]
memory = "512Mi"

[[bundles.external.env]]
name = "MODE"
value = "read"

[[bundles.ports]]
name = "http"
port = 7532
appProtocol = "art.http"
expose = "cluster"

[[bundles.placements]]
env = "local"
kind = "kubernetes"
manifest = "mache.yaml"
`;

test("the fixture is one the parser accepts and the schema accepts", async () => {
  await parseTomlToCluster(BASE);
  assert.deepEqual(errorsFor(BASE), []);
});

// Each of these is a mistake in the file's SHAPE. The parser refuses every
// one, and so must the schema: a schema that let one through would tell an
// editor the file is fine when the build will fail.
const shapeMistakes = [
  ["an unknown top-level table", (t) => `${t}\n[bundels]\nx = 1\n`],
  ["an unknown key on a bundle", (t) => t.replace('tier = "cluster"', 'tier = "cluster"\ntire = "cluster"')],
  ["an unknown key in [bundles.external]", (t) => t.replace("image =", "imgae =")],
  ["a bundle kind that is no variant", (t) => t.replace('kind = "external"', 'kind = "container"')],
  ["a table for a variant the bundle is not", (t) => t.replace("[bundles.external.limits]", '[bundles.workerd]\nhost = "cloister-router"\n\n[bundles.external.limits]')],
  ["a bundle with no kind", (t) => t.replace('kind = "external"\n', "")],
  ["a port number written as a string", (t) => t.replace("port = 7532", 'port = "7532"')],
  ["a tier that is no tier", (t) => t.replace('tier = "cluster"', 'tier = "edge"')],
  ["no metadata name", (t) => t.replace('name = "schema-fixture"\n', "")],
  ["no metadata at all", (t) => t.replace('[metadata]\nname = "schema-fixture"\nversion = "0.0.1"\n', "")],
  ["an unknown key in an [inputs.<name>] table", (t) => `${t}\n[inputs.rosary]\nref = "ghcr.io/x/rosary"\nurlBindingg = "TYPO"\n`],
  // The rest sit in tables the parser rebuilds field by field. Before the
  // schema was the guard, each of these parsed clean and the key was dropped.
  ["an unknown key in a table of a bundle's table", (t) => t.replace('memory = "512Mi"', 'memroy = "512Mi"'), /"bundles\[0\]\.external\.limits\.memroy"/],
  ["an unknown key in a row of a bundle's table", (t) => t.replace('value = "read"', 'vlaue = "read"'), /"bundles\[0\]\.external\.env\[0\]\.vlaue"/],
  ["an unknown key in [gateway.policy]", (t) => `${t}\n[gateway.policy]\nrequireInterlok = true\n`, /"gateway\.policy\.requireInterlok"/],
  ["an unknown table under [gateway]", (t) => `${t}\n[gateway.metdata]\nname = "x"\n`, /"gateway\.metdata"/],
  ["an unknown key on a vault proxy service", (t) => `${t}\n[[gateway.vaultProxyServices]]\nname = "api"\ninjection = "authorizationBearer"\nupstreamBaseURL = "https://api.example.com"\n`, /"gateway\.vaultProxyServices\[0\]\.upstreamBaseURL"/],
  ["an unknown key on a skill", (t) => `${t}\n[[gateway.skills]]\nname = "review"\ndigets = "sha256:00"\n`, /"gateway\.skills\[0\]\.digets"/],
];
for (const [label, edit, named] of shapeMistakes) {
  test(`a shape mistake is refused by the schema and by the parser: ${label}`, async () => {
    const toml = edit(BASE);
    assert.notEqual(toml, BASE, "the edit applied");
    assert.notDeepEqual(errorsFor(toml), [], "the schema refuses it");
    await assert.rejects(parseTomlToCluster(toml), (err) => {
      if (named) assert.match(err.message, named, "the parser names the key it will not drop");
      return true;
    });
  });
}

test("the parser's refusal of a key the schema does not define names it by its path, and leaves its value out", async () => {
  await assert.rejects(parseTomlToCluster(`${BASE}\n[gateway.policy]\nrequireInterlok = "s3cret-value"\n`), (err) => {
    assert.match(err.message, /"gateway\.policy\.requireInterlok"/);
    assert.doesNotMatch(err.message, /s3cret-value/);
    return true;
  });
});

test("a key the schema does not define is found by its path, along the branch its value is written as", () => {
  const paths = (value) => undeclared(value).map((key) => key.at);
  const raw = parseToml(`${BASE}\n[gateway.policy]\nrequireInterlok = "s3cret-value"\n`);
  assert.deepEqual(paths(raw), ["gateway.policy.requireInterlok"]);
  assert.deepEqual(paths(parseToml(BASE)), []);
  // [inputs.<name>] is keyed by name: the name itself is never an unknown key.
  assert.deepEqual(paths(parseToml(`${BASE}\n[inputs.anything-at-all]\nref = "ghcr.io/x/y"\n`)), []);
  assert.deepEqual(paths(parseToml(`${BASE}\n[inputs.rosary]\nreff = "ghcr.io/x/y"\n`)), ["inputs.rosary.reff"]);
  // A bundle whose kind is no variant fits no branch: left to the validation that names it.
  assert.deepEqual(paths(parseToml(BASE.replace('kind = "external"', 'kind = "container"'))), []);
});

const def = (name) => schema.$defs[name];

test("the TOML-only shapes are written the way an operator writes them", () => {
  // A union with a table: one branch per tag, the tag fixed and required.
  assert.deepEqual(schema.properties.bundles.items, { $ref: "#/$defs/Bundle" });
  const bundle = def("Bundle");
  assert.deepEqual(bundle.properties.kind, { type: "string", enum: ["workerd", "external"] });
  assert.ok(bundle.required.includes("kind"));
  assert.equal(bundle.additionalProperties, false);
  // Both variants' tables are fields of the struct, so a typo'd key is named
  // by the struct's own additionalProperties and not lost inside a branch.
  assert.deepEqual(bundle.properties.external, { $ref: "#/$defs/ExternalBundle" });
  assert.deepEqual(bundle.properties.workerd, { $ref: "#/$defs/WorkerdBundle" });
  // The oneOf only pairs a tag with its table: each branch forbids the other's.
  assert.deepEqual(bundle.oneOf, [
    { properties: { kind: { const: "workerd" }, external: false } },
    { properties: { kind: { const: "external" }, workerd: false } },
  ]);
  // A union that carries nothing is a word.
  assert.deepEqual(def("Connection").properties.transport, { type: "string", enum: ["unset", "uds"] });
  // [inputs.<name>]: keyed by name, and the row has no `name` of its own.
  const [byName, asList] = schema.properties.inputs.oneOf;
  assert.deepEqual(byName.additionalProperties, { $ref: "#/$defs/InputSpecByName" });
  assert.equal(Object.hasOwn(def("InputSpecByName").properties, "name"), false);
  assert.deepEqual(asList.items, { $ref: "#/$defs/InputSpec" });
  assert.ok(Object.hasOwn(def("InputSpec").properties, "name"));
  // Nothing is required but what a hand-written file must state.
  assert.deepEqual(schema.required, ["metadata"]);
  assert.deepEqual(def("ClusterMetadata").required, ["name", "version"]);
  for (const [name, d] of Object.entries(schema.$defs)) {
    if (name !== "ClusterMetadata" && !d.oneOf) assert.equal(d.required, undefined, `${name} requires nothing`);
    // A struct with a union requires its tag and nothing else.
    if (d.oneOf) assert.deepEqual(d.required.length, 1, `${name} requires only its tag`);
  }
});

// Each withheld field, written where a cluster.toml would write it, and what
// the schema and the parser say of it. The keys are WITHHELD's, so a field
// withheld without a case here fails the test below. A value the parser once
// let through (`workerdId = ""`, `entryPoint = ""`, any `mode`) is refused
// all the same: the key is withheld.
const WITHHELD_CASES = {
  "Cluster.wires": {
    toml: `${BASE}\n[[wires]]\nfrom = "mache"\nto = "mache"\nbinding = "SELF"\ntransport = "uds"\n`,
    schemaErrors: ['$: unexpected property "wires"'],
    refusal: /\[\[wires\]\], which are retired[\s\S]*ADR-0075 §9[\s\S]*\[\[connections\]\]/,
    // Nothing a cluster.toml can write reaches the struct it held.
    unreached: "Wire",
  },
  "Cluster.edges": {
    toml: `${BASE}\n[[edges]]\nfrom = "alice"\nto = "bob"\nappProtocol = "art.http"\n`,
    schemaErrors: ['$: unexpected property "edges"'],
    refusal: /^cluster\.toml declares \[\[edges\]\], which are retired: nothing read an edge\. What one bundle reaches of another is a \[\[connections\]\] row, to a \[\[bundles\.ports\]\] row the other declares, and its appProtocol is that port's \(ADR-0069 §4, amended 2026-12-26\)\. Remove \[\[edges\]\]$/,
    unreached: "EdgeSpec",
  },
  "Cluster.storage": {
    toml: `${BASE}\n[storage]\ndoStoragePath = "/data/do"\n`,
    schemaErrors: ['$: unexpected property "storage"'],
    refusal: /\[storage\] is retired \(ADR-0078 §4\)/,
    unreached: "StoragePolicy",
  },
  "Bundle.confinement": {
    // BASE's last table is a row of the bundle it declares.
    toml: `${BASE}\n[[bundles.confinement.fs.allow]]\npath = "/srv"\n`,
    schemaErrors: ['$.bundles[0]: unexpected property "confinement"'],
    refusal: /^bundle "mache" declares \[bundles\.confinement\], which is retired: no placement applied it\. A bundle declares what it needs, and each placement gives it that or refuses it \(ADR-0078 §9\)\. In place of fs, [^.]* in \[bundles\.external\]\. Remove \[bundles\.confinement\]$/,
    unreached: "Confinement",
  },
  "ExternalBundle.ipcSocket": {
    toml: `${BASE}\n[[bundles]]\nname = "side"\nkind = "external"\ntier = "cluster"\n[bundles.external]\nipcSocket = ""\n`,
    schemaErrors: ['$.bundles[1].external: unexpected property "ipcSocket"'],
    refusal: /^cluster\.toml sets ipcSocket, which is retired: a \[\[bundles\.ports\]\] row says where a bundle listens \(ADR-0075 §22\)\.\n {2}bundle "side": remove ipcSocket = ""$/,
  },
  "ExternalBundle.httpPort": {
    toml: `${BASE}\n[[bundles]]\nname = "side"\nkind = "external"\ntier = "cluster"\n[bundles.external]\nhttpPort = 0\n`,
    schemaErrors: ['$.bundles[1].external: unexpected property "httpPort"'],
    refusal: /^cluster\.toml sets httpPort, which is retired: a \[\[bundles\.ports\]\] row says where a bundle listens \(ADR-0075 §22\)\.\n {2}bundle "side": remove httpPort = 0$/,
  },
  "InputSpec.requiresSessionRetired": {
    toml: `${BASE}\n[inputs.probe]\nref = "x"\nrequiresSessionRetired = true\n`,
    schemaErrors: ['$.inputs.probe: unexpected property "requiresSessionRetired"'],
    refusal: /^\[inputs\.probe\] sets requiresSessionRetired, which is retired: whether a server needs the MCP session handshake is derived from the transport its server\.json declares \(cloister-553c39\)\. Remove it$/,
  },
  "TenancySpec.workerdId": {
    toml: `${BASE}\n[inputs.probe]\nref = "x"\n[inputs.probe.tenancy]\nworkerdId = ""\n`,
    schemaErrors: ['$.inputs.probe.tenancy: unexpected property "workerdId"'],
    refusal: /^\[inputs\.probe\.tenancy\] sets workerdId, which is retired: it named the bundle the input runs in, and that bundle need not run workerd\. Write host = "" \(ADR-0089 §5\)$/,
  },
  "TenancySpec.sharesWorkerdWith": {
    toml: `${BASE}\n[inputs.probe]\nref = "x"\n[inputs.probe.tenancy]\nsharesWorkerdWith = ["other"]\n`,
    schemaErrors: ['$.inputs.probe.tenancy: unexpected property "sharesWorkerdWith"'],
    refusal: /^\[inputs\.probe\.tenancy\] sets sharesWorkerdWith, which is retired\. Write sharesHostWith = \["other"\] \(ADR-0089 §5\)$/,
  },
  "ServiceBindingProxySpec.upstreamHost": {
    toml: `${BASE}\n[[routes]]\npath = "/identity"\nkind = "serviceBindingProxy"\n[routes.serviceBindingProxy]\nbinding = "NOTME"\nstripPrefix = "/identity"\nupstreamHost = ""\n`,
    schemaErrors: ['$.routes[0].serviceBindingProxy: unexpected property "upstreamHost"'],
    refusal: /^route "\/identity" sets upstreamHost, which is retired: nothing read it\. A request through the binding names the authority the gateway's host dials\. Remove upstreamHost \(ADR-0075 §18\)$/,
  },
  "HttpForwardBackend.protocolModeRetired": {
    toml: `${BASE}\n[[routes]]\npath = "/mcp"\nkind = "mcp"\n[[routes.mcp.backends]]\nname = "lsp"\nhandlesPrefix = "lsp_"\nkind = "mcpProxy"\n[routes.mcp.backends.mcpProxy]\nurlBinding = "LLO_MCP_URL"\nprotocolModeRetired = ""\n`,
    schemaErrors: ['$.routes[0].mcp.backends[0].mcpProxy: unexpected property "protocolModeRetired"'],
    refusal: /^backend "lsp" sets protocolModeRetired, which is retired: the backend's mode is protocolMode, one of "current", "next" and "auto" \(ADR-0015, amended 2026-12-23\)\. Remove protocolModeRetired$/,
  },
  "PlacementSpec.sharesNetworkOf": {
    toml: `${BASE}\n[[bundles]]\nname = "side"\nkind = "external"\ntier = "cluster"\n[[bundles.placements]]\nenv = "compose"\nkind = "compose"\nsharesNetworkOf = "mache"\n`,
    schemaErrors: ['$.bundles[1].placements[0]: unexpected property "sharesNetworkOf"'],
    refusal: /^bundle "side" placement env "compose" sets sharesNetworkOf, which is retired: a bundle in another's network namespace reaches all that the other does, and each has a namespace of its own now\. Where the bundle serves a port on loopback alone, write loopbackOnly = true on that \[\[bundles\.ports\]\] row, and \$\{CLOISTER_ADDR_<port>\} where its program is told to listen\. Remove sharesNetworkOf \(ADR-0091 §4\)$/,
  },
  "WorkerdBundle.entryPoint": {
    toml: `${BASE}\n[[bundles]]\nname = "tool"\ntier = "cluster"\nkind = "workerd"\nworkerdServiceName = "tool"\n[bundles.workerd]\nhost = "edge"\nentryPoint = ""\n`,
    // BASE declares the first bundle.
    schemaErrors: ['$.bundles[1].workerd: unexpected property "entryPoint"'],
    refusal: /^bundle "tool" has kind "workerd", a Worker inside another bundle's workerd, and sets entryPoint, which is retired: nothing read it\. A Worker's code is declared where workerd reads it, in its host's workerd config\. Remove entryPoint \(ADR-0089 §3\)$/,
  },
  "TenancySpec.mode": {
    toml: `${BASE}\n[inputs.probe]\nref = "x"\n[inputs.probe.tenancy]\nmode = "co-located"\n`,
    schemaErrors: ['$.inputs.probe.tenancy: unexpected property "mode"'],
    refusal: /^\[inputs\.probe\.tenancy\] sets mode, which nothing reads: host names the bundle an input runs in, and with no host it runs in the bundle of its own name or outside the cluster; a bundle that runs once per tenant says perTenant = true \(ADR-0030 §A5, amended 2026-12-21\)\. Remove mode$/,
  },
  "Connection.vaultSlice": {
    toml: `${BASE}\n[inputs.probe]\nref = "x"\n[inputs.probe.connection]\nvaultSlice = ""\n`,
    schemaErrors: ['$.inputs.probe.connection: unexpected property "vaultSlice"'],
    refusal: /^\[inputs\.probe\.connection\] sets vaultSlice, which nothing reads: no transport cloister dials carries a credential yet, and a uds connection needs none \(ADR-0051 §5\)\. Remove vaultSlice\. An input whose server asks for a credential names the vault service that sends it, as its vaultService \(ADR-0092 §6\)$/,
  },
};

test("every withheld field has a case, and only a withheld field does", () => {
  assert.deepEqual(Object.keys(WITHHELD_CASES).sort(), Object.keys(WITHHELD).sort());
});

for (const [field, { toml, schemaErrors, refusal, unreached }] of Object.entries(WITHHELD_CASES)) {
  test(`a withheld field is kept by capnp, offered by no table, and refused by the parser: ${field}`, async () => {
    const [struct, key] = field.split(".");
    // capnp keeps the field for its ordinal (ADR-0004), so the source schema
    // has it: a name here that the source lacks is a mistake in the table.
    const source = JSON.parse(readFileSync(SOURCE_PATH, "utf8"));
    assert.ok(Object.hasOwn(source.$defs[struct].properties, key), `${field} is a field of cluster.capnp`);
    // No table a cluster.toml writes offers it: neither the struct's, nor one
    // the published schema derives from it (TOML_DERIVED).
    const tables = [struct === "Cluster" ? schema : def(struct), ...Object.entries(TOML_DERIVED).filter(([, d]) => d.from === struct).map(([name]) => def(name))];
    for (const table of tables) assert.equal(Object.hasOwn(table.properties, key), false, `${field} is not offered`);
    if (unreached) assert.equal(Object.hasOwn(schema.$defs, unreached), false, "nothing a cluster.toml can write reaches it");
    // The decision that withholds it is a citation the refusal makes.
    // An ADR whose sections are not numbered is cited by the amendment that
    // decides it, which the ADR holds.
    assert.match(WITHHELD[field].decision, /^(ADR-\d{4} §[A-Z]?\d+|ADR-\d{4}, amended \d{4}-\d{2}-\d{2}|cloister-[0-9a-f]{6})$/);
    const amended = /^ADR-(\d{4}), amended (\d{4}-\d{2}-\d{2})$/.exec(WITHHELD[field].decision);
    if (amended) {
      const [adr] = readdirSync(ADR_DIR).filter((name) => name.startsWith(`${amended[1]}-`) && name.endsWith(".md"));
      assert.ok(adr, `ADR-${amended[1]} is in docs/adr`);
      const headings = readFileSync(resolve(ADR_DIR, adr), "utf8").split("\n").filter((line) => line.startsWith("## "));
      assert.ok(headings.some((h) => h.startsWith(`## Amendment ${amended[2]} `)), `ADR-${amended[1]} holds an amendment of ${amended[2]}`);
    }
    assert.notEqual(toml, BASE, "the case writes the field");
    assert.deepEqual(errorsFor(toml), schemaErrors);
    await assert.rejects(parseTomlToCluster(toml), (err) => {
      assert.match(err.message, refusal);
      assert.ok(err.message.includes(WITHHELD[field].decision), "the refusal names the decision");
      return true;
    });
  });
}

/** Every tracked file `start` loads, by its imports, and each load no reader can follow. */
function reach(start) {
  const reached = new Set();
  const loaders = [];
  const visit = (file) => {
    if (reached.has(file)) return;
    reached.add(file);
    if (![".mjs", ".js", ".ts"].includes(posix.extname(file))) return;
    const read = readImports(file, readFileSync(resolve(ROOT, file), "utf8"));
    loaders.push(...read.loaders);
    for (const spec of read.specifiers) {
      if (spec.startsWith(".")) visit(posix.normalize(posix.join(posix.dirname(file), spec)));
    }
  };
  visit(start);
  return { reached, loaders };
}

test("the generator loads nothing it writes, so it can write the schema afresh", () => {
  // The parser loads the published schema when it is imported
  // (toml-schema.mjs), so a generator that imported it could not run where
  // the file is missing or does not parse, which is when it is needed.
  const written = relative(ROOT, SCHEMA_PATH);
  const generator = reach("gen/cluster-toml-schema.mjs");
  assert.deepEqual(generator.loaders, [], "every module it reaches writes its imports as literals");
  assert.equal(generator.reached.has(written), false, `the generator does not load ${written}`);
  // The walk follows the graph: it reaches what the generator does read, and
  // from the parser it finds the load.
  assert.ok(generator.reached.has("cli/lib/cluster/withheld-fields.mjs"));
  assert.ok(generator.reached.has(relative(ROOT, SOURCE_PATH)));
  assert.ok(reach("cli/lib/cluster/toml-to-cluster.mjs").reached.has(written));
});

test("what replaces [storage] is offered, where the bundle's image is", () => {
  assert.equal(def("ExternalBundle").properties.state.type, "string");
});

test("a route's variants and a vault service's injection are unions too", () => {
  const routeKinds = def("Route").properties.kind.enum;
  assert.ok(routeKinds.includes("health") && routeKinds.includes("mcp"), routeKinds.join(", "));
  assert.equal(Object.hasOwn(def("Route").properties, "health"), false, "a variant that carries nothing has no table");
  assert.ok(Object.hasOwn(def("Route").properties, "mcp"));
  const health = def("Route").oneOf.find((b) => b.properties.kind.const === "health");
  assert.equal(health.properties.mcp, false, "choosing a variant with no table forbids every table");
  const injections = def("VaultProxyService").properties.injection.enum;
  assert.ok(injections.includes("authorizationBearer") && injections.includes("headerNamed"), injections.join(", "));
});

test("a typo'd key inside a bundle is named, not lost in a oneOf", () => {
  const errors = errorsFor(BASE.replace('tier = "cluster"', 'tier = "cluster"\ntire = "cluster"'));
  assert.deepEqual(errors, ['$.bundles[0]: unexpected property "tire"']);
  // The wrong variant's table is refused, at the bundle.
  const wrong = errorsFor(BASE.replace("[bundles.external.limits]", '[bundles.workerd]\nhost = "cloister-router"\n\n[bundles.external.limits]'));
  assert.ok(wrong.length >= 1 && wrong.every((e) => e.startsWith("$.bundles[0]")), wrong.join("; "));
});

test("the schema comes from LLO's generator, and holds only what a cluster.toml can reach", () => {
  const source = JSON.parse(readFileSync(SOURCE_PATH, "utf8"));
  assert.match(source.$comment, /Generated by schema-bridge/);
  // Every struct cluster.capnp declares that a cluster holds is here by name.
  for (const name of ["Bundle", "ExternalBundle", "BundleLimits", "PortSpec", "PlacementSpec", "ConnectionSpec", "Gateway"]) {
    assert.ok(Object.hasOwn(source.$defs, name) && Object.hasOwn(schema.$defs, name), name);
  }
  // A type cluster.capnp declares for another file is not part of this one.
  assert.ok(Object.hasOwn(source.$defs, "GeneratedBackend"));
  assert.equal(Object.hasOwn(schema.$defs, "GeneratedBackend"), false);
  // Every reference resolves.
  const refs = JSON.stringify(schema).match(/#\/\$defs\/[A-Za-z]+/g) ?? [];
  assert.ok(refs.length > 20);
  for (const ref of refs) assert.ok(Object.hasOwn(schema.$defs, ref.replace("#/$defs/", "")), ref);
});

test("the schema carries the descriptions written on cluster.capnp", () => {
  // `$Traits.doc("...")` on a struct or field becomes `description` here, which
  // is what an editor shows on hover. schema-bridge recognises the annotation
  // by id, so this also holds the vendored manifest/_traits.capnp to LLO's ids:
  // with the wrong id the descriptions would simply be absent.
  assert.match(def("PortSpec").properties.expose.description, /^Who may reach the port\./);
  assert.match(def("PlacementSpec").description, /^Where a bundle runs/);
  assert.match(def("Bundle").description, /^One unit of deployment/);
  assert.match(schema.properties.connections.description, /^Declared outbound connections/);
  // A definition the TOML schema derives keeps its own.
  assert.match(def("InputSpecByName").description, /^An external tool/);
  // Every field an operator writes for a bundle, a port, a placement or a connection has one.
  for (const name of ["Bundle", "ExternalBundle", "PortSpec", "PlacementSpec", "ConnectionSpec", "ConnectionTarget", "BundleLimits", "EnvVar"]) {
    for (const [field, sub] of Object.entries(def(name).properties)) {
      if (sub.$ref || sub.items?.$ref || def(name).oneOf?.some((b) => Object.hasOwn(b.properties, field))) continue;
      assert.ok(typeof sub.description === "string" && sub.description.length > 10, `${name}.${field} has no description`);
    }
  }
});
