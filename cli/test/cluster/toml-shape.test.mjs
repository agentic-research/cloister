// SPDX-License-Identifier: AGPL-3.0-or-later
//
// cli/lib/cluster/toml-shape.mjs: the parser reads a cluster.toml into the
// capnp shape by one rule for unions, and carries every other value as
// written, so the schema validation refuses a value of the wrong type by its
// field. The parser used to rebuild each table from a list of its fields, and
// replaced a value of the wrong type with the default without a word.

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";

import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { capnpSchema, capnpShape, isVoid, resolve as resolveRef, taggedUnion } from "../../lib/cluster/toml-shape.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

const METADATA = `[metadata]\nname = "shape-fixture"\nversion = "0.0.1"\n`;
/** A file: keys at its root, then [metadata], then the tables. */
const file = (tables, rootKeys = "") => `${rootKeys}\n${METADATA}\n${tables}\n`;
/** One external bundle, with keys of its own, keys of its [bundles.external], and tables after it. */
const bundle = ({ fields = "", external = "", after = "" } = {}) => `
[[bundles]]
name = "tool"
kind = "external"
tier = "cluster"
${fields}

[bundles.external]
image = "example.com/tool:1"
${external}

${after}`;
const SERVICE = `
[[gateway.vaultProxyServices]]
name = "upstream"
upstreamBaseUrl = "https://api.example.com"
injection = "authorizationBearer"
`;

// Each table the parser used to rebuild field by field, with a value of the
// wrong type in it. Each was read as the field's default.
const WRONG_TYPES = [
  ["a bundle's description", file(bundle({ fields: "description = 1" })), "bundles.0.description"],
  ["a bundle's perTenant", file(bundle({ fields: 'perTenant = "yes"' })), "bundles.0.perTenant"],
  ["a bundle's holdsCredential", file(bundle({ fields: 'holdsCredential = "KEY"' })), "bundles.0.holdsCredential"],
  ["a bundle's workerdServiceName", file(bundle({ fields: "workerdServiceName = 7" })), "bundles.0.workerdServiceName"],
  ["a bundle's hypervisorRationale", file(bundle({ fields: "hypervisorRationale = true" })), "bundles.0.hypervisorRationale"],
  ["a bundle's confinement", file(bundle({ fields: 'confinement = "none"' })), "bundles.0.confinement"],
  ["a confinement's fs.allow", file(bundle({ after: '[bundles.confinement.fs]\nallow = "/srv"' })), "bundles.0.confinement.fs.allow"],
  ["an fs.allow entry's path", file(bundle({ after: "[bundles.confinement.fs]\nallow = [{ path = 1 }]" })), "bundles.0.confinement.fs.allow.0.path"],
  ["a confinement's allowHosts", file(bundle({ after: '[bundles.confinement.network]\nallowHosts = "example.com"' })), "bundles.0.confinement.network.allowHosts"],
  ["a confinement's port", file(bundle({ after: '[bundles.confinement.port]\nbind = "8080"' })), "bundles.0.confinement.port.bind"],
  ["a confinement's credentialSource", file(bundle({ after: "[bundles.confinement]\ncredentialSource = 1" })), "bundles.0.confinement.credentialSource"],
  ["the inputs", file("", 'inputs = "probe"'), "inputs"],
  ["an input's ref", file("[inputs.probe]\nref = 1"), "inputs.0.ref"],
  ["an input's provides", file('[inputs.probe]\nref = "x"\nprovides = "cloister/mcp-tool/v1"'), "inputs.0.provides"],
  ["an input's tenancy", file('[inputs.probe]\nref = "x"\n\n[inputs.probe.tenancy]\ntrustedTier = "yes"'), "inputs.0.tenancy.trustedTier"],
  ["an input's connection", file('[inputs.probe]\nref = "x"\n\n[inputs.probe.connection]\nsocketPath = 1'), "inputs.0.connection.socketPath"],
  ["the gateway's metadata", file("[gateway.metadata]\nname = 1"), "gateway.metadata.name"],
  ["the actor's fingerprint", file("[gateway.actor]\nfingerprint = 1"), "gateway.actor.fingerprint"],
  ["the actor's algorithm", file("[gateway.actor]\nalgorithm = 1"), "gateway.actor.algorithm"],
  ["the policy's certificate lifetime", file('[gateway.policy]\nmaxCertLifetimeSeconds = "300"'), "gateway.policy.maxCertLifetimeSeconds"],
  ["the policy's requireInterlock", file('[gateway.policy]\nrequireInterlock = "yes"'), "gateway.policy.requireInterlock"],
  ["a vault service's rate limit", file(`${SERVICE}rateLimitPerMinute = "60"`), "gateway.vaultProxyServices.0.rateLimitPerMinute"],
  ["a vault service's subjects", file(`${SERVICE}defaultAllowedSubs = "spiffe://x"`), "gateway.vaultProxyServices.0.defaultAllowedSubs"],
  [
    "a vault service's header name",
    file('[[gateway.vaultProxyServices]]\nname = "upstream"\ninjection = "headerNamed"\n\n[gateway.vaultProxyServices.headerNamed]\nname = 1'),
    "gateway.vaultProxyServices.0.injection.headerNamed.name",
  ],
  ["a harness target", file("[[gateway.harnessTargets]]\nname = 1"), "gateway.harnessTargets.0.name"],
  ["a skill", file('[[gateway.skills]]\nname = "review"\ndigest = 1'), "gateway.skills.0.digest"],
  ["the edges", file("", 'edges = "a"'), "edges"],
  ["an edge", file("[[edges]]\nfrom = 1"), "edges.0.from"],
  ["the routes", file("", 'routes = "a"'), "routes"],
  ["an mcp route's backends", file('[[routes]]\npath = "/mcp"\nkind = "mcp"\n\n[routes.mcp]\nbackends = "mache"'), "routes.0.kind.mcp.backends"],
];

for (const [label, toml, path] of WRONG_TYPES) {
  test(`${label} of the wrong type is refused by its field, not read as the default`, async () => {
    await assert.rejects(parseTomlToCluster(toml), (error) => {
      assert.match(error.message, /^cluster schema validation failed:\n/);
      assert.ok(error.message.includes(`\n  - ${path}: `), error.message);
      return true;
    });
  });
}

// A union's word names one of its members. `transport = "UDS"` used to read
// as no transport at all.
const UNION_REFUSALS = [
  ["a bundle's kind", file('[[bundles]]\nname = "tool"\nkind = "Workerd"'), 'bundles[0].kind is "Workerd", which is none of "workerd", "external"'],
  ["a route's kind", file('[[routes]]\npath = "/x"\nkind = "helth"'), 'routes[0].kind is "helth", which is none of "health", "mcp", '],
  [
    "a backend's kind",
    file('[[routes]]\npath = "/mcp"\nkind = "mcp"\n\n[[routes.mcp.backends]]\nkind = "proxy"'),
    'routes[0].mcp.backends[0].kind is "proxy", which is none of ',
  ],
  ["a vault service's injection", file('[[gateway.vaultProxyServices]]\nname = "upstream"\ninjection = "bearer"'), 'gateway.vaultProxyServices[0].injection is "bearer", which is none of "authorizationBearer", '],
  ["an input's transport", file('[inputs.probe]\nref = "x"\n\n[inputs.probe.connection]\ntransport = "UDS"'), 'inputs.probe.connection.transport is "UDS", which is none of "unset", "uds"'],
  // A union whose members carry tables states its word: the published schema requires it.
  ["a bundle with no kind", file('[[bundles]]\nname = "tool"'), 'bundles[0].kind is not set: write kind = one of "workerd", "external"'],
  ["a route with no kind", file('[[routes]]\npath = "/x"'), 'routes[0].kind is not set: write kind = one of "health", '],
  ["a vault service with no injection", file('[[gateway.vaultProxyServices]]\nname = "upstream"'), "gateway.vaultProxyServices[0].injection is not set: write injection = one of "],
  // The spellings ADR-0025 weighed and rejected are not read as another shape.
  [
    "a kind written as a table",
    file('[[bundles]]\nname = "tool"\nkind = { external = { image = "example.com/tool:1" } }'),
    'bundles[0].kind is a table, and is written as a word: one of "workerd", "external" (ADR-0025)',
  ],
  ["a transport written as a number", file('[inputs.probe]\nref = "x"\n\n[inputs.probe.connection]\ntransport = 1'), "inputs.probe.connection.transport is a number, and is written as a word"],
  // The table of a member the union is not.
  [
    "a route's table of another kind",
    file('[[routes]]\npath = "/x"\nkind = "health"\n\n[routes.mcp]\nbackends = []'),
    'routes[0].mcp is the table of kind = "mcp", and routes[0].kind is "health": remove the table, or set kind = "mcp"',
  ],
];

for (const [label, toml, message] of UNION_REFUSALS) {
  test(`${label}: refused, naming the words it may be`, async () => {
    await assert.rejects(parseTomlToCluster(toml), (error) => {
      assert.ok(error.message.startsWith(message), error.message);
      return true;
    });
  });
}

test("each union's word and table become the member capnp writes, and a table left out is an empty one", () => {
  const shaped = capnpShape(parseToml(file(`
[[bundles]]
name = "host"
kind = "external"

[[bundles]]
name = "tool"
kind = "workerd"

[bundles.workerd]
host = "host"

[[routes]]
path = "/healthz"
kind = "health"

[[routes]]
path = "/mcp"
kind = "mcp"

[[routes.mcp.backends]]
kind = "serviceBinding"

[routes.mcp.backends.serviceBinding]
binding = "MACHE"
`)));
  assert.deepEqual(shaped.bundles.map((b) => b.kind), [{ external: {} }, { workerd: { host: "host" } }]);
  assert.deepEqual(shaped.routes.map((r) => r.kind), [
    { health: null },
    { mcp: { backends: [{ kind: { serviceBinding: { binding: "MACHE" } } }] } },
  ]);
});

test("a struct the file leaves out is an empty one, whose unions of words are their first member", () => {
  const [input] = capnpShape(parseToml(file('[inputs.probe]\nref = "x"'))).inputs;
  assert.deepEqual(input, { name: "probe", ref: "x", tenancy: {}, connection: { transport: { unset: null } } });
  const [tool] = capnpShape(parseToml(file(bundle()))).bundles;
  assert.deepEqual(tool.confinement, { fs: {}, network: {}, port: {} });
});

test("every other value is carried as written, and a bare fs.allow path is the row it stands for", () => {
  const [tool] = capnpShape(parseToml(file(bundle({
    fields: 'perTenant = "yes"',
    after: '[bundles.confinement.fs]\nallow = ["/srv", { path = "/workspace", mode = "RW" }]',
  })))).bundles;
  assert.equal(tool.perTenant, "yes", "the schema refuses it, by its field");
  assert.deepEqual(tool.confinement.fs.allow, [{ path: "/srv" }, { path: "/workspace", mode: "RW" }]);
});

test("a document of another definition is read in its shape, and each value of a map as the definition the map holds", () => {
  // cluster.lock.toml is a ClusterLock, whose inputs are a map of LockedInput.
  const digest = `sha256:${"a".repeat(64)}`;
  const lock = parseToml(`schema = "s"\n\n[inputs.x]\nref = "r"\n\n[inputs.y.oci]\nidentifier = "ghcr.io/o/y"\ndigest = "${digest}"\n`);
  assert.deepEqual(capnpShape(lock, "ClusterLock"), {
    schema: "s",
    inputs: { x: { ref: "r", oci: {} }, y: { oci: { identifier: "ghcr.io/o/y", digest } } },
  });
  // A map, or a value in one, that is not a table is carried as written.
  assert.deepEqual(capnpShape({ inputs: [] }, "ClusterLock"), { inputs: [] });
  assert.deepEqual(capnpShape({ inputs: { x: "r" } }, "ClusterLock"), { inputs: { x: "r" } });
});

test("each key is one of its table's own, so a key named for a property every object has is carried for the schema to refuse", () => {
  // An assignment to `__proto__` sets an object's prototype, so a table built
  // by assigning its keys would drop that one, and nothing would refuse it.
  const shaped = capnpShape(parseToml('schema = "s"\n__proto__ = 1\n\n[inputs.x]\nconstructor = 2\n'), "ClusterLock");
  assert.deepEqual(Object.keys(shaped), ["schema", "inputs", "__proto__"]);
  assert.equal(Object.getOwnPropertyDescriptor(shaped, "__proto__").value, 1);
  assert.deepEqual(Object.keys(shaped.inputs.x), ["oci", "constructor"]);
  assert.equal(Object.getOwnPropertyDescriptor(shaped.inputs.x, "constructor").value, 2);
});

test("a union whose members carry nothing, left out, is its first member, which is what capnp reads one that is not set as", (t) => {
  // memberOf gives the first member; capnp gives the member with the lowest
  // ordinal. This holds the two to one another for every such union, by
  // asking capnp for the struct's default.
  const root = capnpSchema();
  const unions = [];
  for (const [name, def] of Object.entries(root.$defs)) {
    for (const [key, field] of Object.entries(def.properties ?? {})) {
      const variants = taggedUnion(resolveRef(field, root));
      if (variants && variants.every((v) => isVoid(v.payload))) unions.push({ name, key, first: variants[0].tag });
    }
  }
  assert.ok(unions.some((u) => u.name === "Connection" && u.key === "transport"), "an input's transport is one");
  const dir = mkdtempSync(join(tmpdir(), "toml-shape-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const defaults = join(dir, "defaults.capnp");
  writeFileSync(defaults, [
    "@0xd1c0ffee12345678;",
    'using C = import "/manifest/cluster.capnp";',
    ...unions.map((u, i) => `const default${i} :C.${u.name} = ();`),
    "",
  ].join("\n"));
  unions.forEach((u, i) => {
    const out = execFileSync("capnp", ["eval", "--no-standard-import", `-I${ROOT}`, defaults, `default${i}`, "-o", "json"], { encoding: "utf8" });
    assert.deepEqual(Object.keys(JSON.parse(out)[u.key] ?? {}), [u.first], `${u.name}.${u.key}`);
  });
});

test("an input that sets requiresSessionRetired is refused, saying what decides it", async () => {
  await assert.rejects(
    parseTomlToCluster(file('[inputs.probe]\nref = "x"\nrequiresSessionRetired = false')),
    /\[inputs\.probe\] sets requiresSessionRetired, which is retired: whether a server needs the MCP session handshake is derived from the transport its server\.json declares \(cloister-553c39\)/,
  );
});
