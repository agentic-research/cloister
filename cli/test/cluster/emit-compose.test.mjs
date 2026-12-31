// cli/test/cluster/emit-compose.test.mjs
//
// Run with: node --test cli/test/cluster/emit-compose.test.mjs
//
// Unit tests for the tenancy-aware compose emitter (ADR-0030 §A1 + §A5).
// Per cloister-0ecb6c.

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { readCompose } from "../../lib/cluster/compose-file.mjs";
import { RELAY_CONFIG } from "../../lib/cluster/compose-relay.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { GATEWAY_ARGS, GATEWAY_BINDINGS } from "../../lib/cluster/gateway-host.mjs";
import { bundleIn, editToml, headerOf } from "../fixtures/parsed.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

// ── Test fixtures ────────────────────────────────────────────────────────

/** The gateway image's command (apko.yaml's `cmd`), which a gateway declares in `args`. */

/**
 * Minimal cluster shape — one external bundle, no inputs. Lets each
 * test add its own complexity without each fixture restating the
 * boilerplate.
 */
function baseCluster(overrides = {}) {
  return {
    metadata: { name: "test", version: "0.0.1" },
    bundles: [
      {
        name: "cloister-router",
        description: "Test router",
        tier: "hypervisor",
        holdsCredential: [],
        workerdServiceName: "cloister",
        hypervisorRationale: "test",
        ports: [{ name: "rpc", port: 0, socket: "/run/cloister-uds/router.sock", appProtocol: "art.http", expose: "none" }],
        kind: {
          external: {
            image: "cloister:0.1",
            args: [],
            env: [],
          },
        },
      },
    ],
    wires: [],
    inputs: [],
    routes: [],
    gateway: {
      metadata: { name: "", version: "" },
      actor: { fingerprint: "", algorithm: "ed25519", pubkeyBinding: "", attestationRepo: "", tunnelEndpoint: "" },
      policy: { maxCertLifetimeSeconds: 0, requireInterlock: false, minAlgorithm: "" },
    },
    edges: [],
    ...overrides,
  };
}

function inputWithTenancy(name, tenancy = {}) {
  return {
    name,
    ref: `github://test/${name}@main`,
    version: "0.1.0",
    digest: "",
    from: "",
    provides: [],
    requires: [],
    urlBinding: "",
    serviceBinding: "",
    tenancy: {
      mode: "",
      workerdId: "",
      trustedTier: false,
      sharesWorkerdWith: [],
      host: "",
      sharesHostWith: [],
      ...tenancy,
    },
  };
}

/** The tenancy of an input that runs in baseCluster's router, which is of the hypervisor tier (ADR-0030 §A5). */
const IN_ROUTER = { host: "cloister-router", trustedTier: true };

// ── Declared state at /data: named volume vs host bind (ADR-0078 §4) ──────

/** baseCluster, with the router declaring the state it keeps. */
function statefulCluster(state = "cloister-do") {
  const cluster = baseCluster();
  cluster.bundles[0].kind.external.state = state;
  return cluster;
}

// ── The gateway's configuration values (ADR-0090 §5) ──────────────────────

const valueRow = (name, fields) => ({ name, value: "", connection: "", path: "", secret: "", secretKey: "", ...fields });
const SECRET_IN_FILE = "set it to the secret this file's header names";

test("emitCompose: the gateway's host gets each value of its configuration as a variable: a literal as written, a secret from compose's environment", () => {
  const cluster = baseCluster();
  const row = valueRow;
  cluster.bundles[0].kind.external.env = [row("INTERLACE_ACTOR_FP", { value: "sha256:abc" })];
  const out = emitCompose(cluster);
  // After the authorities and the host's name, which every placement sets (ADR-0075 §18).
  assert.match(out, /^ {4}environment:\n {6}- "CLOISTER_AUTHORITIES=\{\}"\n {6}- "CLOISTER_NAMES=cloister-router"\n {6}- "INTERLACE_ACTOR_FP=sha256:abc"$/m);
  // Its config takes the value from workerd's environment. A secret is the
  // variable of compose's environment that holds it: the file names the
  // variable and holds no value, and compose refuses to start while it is
  // unset or empty (ADR-0074 §4, amended 2026-12-09).
  cluster.bundles[0].kind.external.env = [row("RECEIPT_SIGNING_KEY", { secret: "RECEIPT_KEY" }), row("KEK_HELPER_TOKEN", { secret: "HELPER_TOKEN" })];
  const secret = emitCompose(cluster);
  assert.match(secret, new RegExp(`^ {6}- "RECEIPT_SIGNING_KEY=\\$\\{RECEIPT_KEY:\\?${SECRET_IN_FILE}\\}"\\n {6}- "KEK_HELPER_TOKEN=\\$\\{HELPER_TOKEN:\\?${SECRET_IN_FILE}\\}"$`, "m"));
  assert.match(secret, /^# Secrets\. Compose takes each from the environment it runs in, or the \.env file$/m);
  assert.match(secret, /^# {3}RECEIPT_KEY: secret "RECEIPT_KEY", read as env RECEIPT_SIGNING_KEY of "cloister-router"\n# {3}HELPER_TOKEN: secret "HELPER_TOKEN", read as env KEK_HELPER_TOKEN of "cloister-router"$/m);
  assert.deepEqual(
    readCompose(secret, { env: { RECEIPT_KEY: "k$1", HELPER_TOKEN: "k2" } }).services["cloister-router"].environment,
    [`${GATEWAY_BINDINGS.authorities}={}`, `${GATEWAY_BINDINGS.names}=cloister-router`, "RECEIPT_SIGNING_KEY=k$1", "KEK_HELPER_TOKEN=k2"],
  );
  for (const env of [{ HELPER_TOKEN: "k2" }, { RECEIPT_KEY: "", HELPER_TOKEN: "k2" }]) {
    assert.throws(() => readCompose(secret, { env }), new RegExp(`^MissingVariable: required variable RECEIPT_KEY is missing a value: ${SECRET_IN_FILE}$`));
  }
  // A host whose own Worker is not the gateway's reads no variable, and the
  // emitter refuses the row by the parser's rule.
  const other = baseCluster();
  other.bundles[0].workerdServiceName = "edge";
  other.bundles[0].kind.external.env = [row("LEVEL", { value: "debug" })];
  assert.throws(() => emitCompose(other), /declares env row "LEVEL" bound to no connection\. A Worker reads the bindings its workerd config declares/);
});

test("emitCompose: the variable that holds a secret is the one its compose placement names, one value with no key", () => {
  const withSecrets = (env, secrets) => {
    const c = baseCluster();
    c.bundles[0].kind.external.env = env;
    if (secrets) c.bundles[0].placements = [{ env: "compose", kind: "compose", manifest: "", ports: [], name: "", secrets }];
    return c;
  };
  const named = (variable, secret) => ({ variable, secret, secretKey: "" });
  // A variable's name is letters, digits and "_", not starting with a digit,
  // so a secret named otherwise needs its variable named.
  assert.throws(
    () => emitCompose(withSecrets([valueRow("KEK_HELPER_TOKEN", { secret: "helper-token" })])),
    /emit-compose: bundle "cloister-router" env "KEK_HELPER_TOKEN" reads secret "helper-token", which compose takes from a variable of the environment it runs in, and "helper-token" is not a variable's name \(letters, digits and "_", not starting with a digit\)\. If the variable has another name, a \[\[bundles\.placements\.secrets\]\] row on its compose placement for env "compose" names the variable$/,
  );
  const renamed = emitCompose(withSecrets([valueRow("KEK_HELPER_TOKEN", { secret: "helper-token" })], [named("KEK_HELPER_TOKEN", "HELPER_V")]));
  assert.match(renamed, new RegExp(`- "KEK_HELPER_TOKEN=\\$\\{HELPER_V:\\?${SECRET_IN_FILE}\\}"`));
  assert.match(renamed, /^# {3}HELPER_V: secret "helper-token", read as env KEK_HELPER_TOKEN of "cloister-router"$/m);
  assert.throws(
    () => emitCompose(withSecrets([valueRow("KEK_HELPER_TOKEN", { secret: "helper-token" })], [named("KEK_HELPER_TOKEN", "helper-v")])),
    /reads secret "helper-v", which compose takes from a variable of the environment it runs in, and "helper-v" is not a variable's name \(letters, digits and "_", not starting with a digit\)$/,
  );
  // A variable holds one value, with no key or version: a row that reads
  // another key than the default has its variable named, which holds that key's value.
  assert.throws(
    () => emitCompose(withSecrets([valueRow("RECEIPT_SIGNING_KEY", { secret: "RECEIPT_KEY", secretKey: "3" })])),
    /emit-compose: bundle "cloister-router" env "RECEIPT_SIGNING_KEY" reads key "3" of secret "RECEIPT_KEY"\. Compose takes a secret from a variable of the environment it runs in, which holds one value, with no key or version, so a \[\[bundles\.placements\.secrets\]\] row on its compose placement for env "compose" names the variable that holds that key's value$/,
  );
  const keyed = emitCompose(withSecrets([valueRow("RECEIPT_SIGNING_KEY", { secret: "RECEIPT_KEY", secretKey: "3" })], [named("RECEIPT_SIGNING_KEY", "RECEIPT_KEY_3")]));
  assert.match(keyed, /^# {3}RECEIPT_KEY_3: secret "RECEIPT_KEY" at key "3", read as env RECEIPT_SIGNING_KEY of "cloister-router"$/m);
  // One variable holds one secret at one key; two rows that read the same one share it.
  assert.throws(
    () => emitCompose(withSecrets([valueRow("RECEIPT_SIGNING_KEY", { secret: "SIGNING" }), valueRow("KEK_HELPER_TOKEN", { secret: "helper" })], [named("KEK_HELPER_TOKEN", "SIGNING")])),
    /^Error: emit-compose: variable "SIGNING" is read for secret "SIGNING" at key "latest" \(bundle "cloister-router" env "RECEIPT_SIGNING_KEY"\) and for secret "helper" at key "latest" \(bundle "cloister-router" env "KEK_HELPER_TOKEN"\), and a variable holds one value\. A \[\[bundles\.placements\.secrets\]\] row names another variable for one of them$/,
  );
  const shared = emitCompose(withSecrets([valueRow("RECEIPT_SIGNING_KEY", { secret: "SHARED" }), valueRow("KEK_HELPER_TOKEN", { secret: "SHARED" })]));
  assert.match(shared, /^# {3}SHARED: secret "SHARED", read as env RECEIPT_SIGNING_KEY of "cloister-router", env KEK_HELPER_TOKEN of "cloister-router"$/m);
  // A file with no secret has no secrets section.
  assert.doesNotMatch(emitCompose(baseCluster()), /Secrets\./);
});

test("emitCompose: a declared state → its named volume at /data + a top-level declaration", () => {
  const out = emitCompose(statefulCluster());
  assert.match(out, /^ {6}- cloister-do:\/data$/m);
  assert.match(out, /^ {2}cloister-do:$/m); // declared under top-level volumes:
  assert.match(out, /^ {4}# the state cloister-router keeps across runs, at \/data$/m);
});

test("emitCompose: the volume is the state's name, not the bundle's", () => {
  const out = emitCompose(statefulCluster("router-store"));
  assert.match(out, /^ {6}- router-store:\/data$/m);
  assert.match(out, /^ {2}router-store:$/m);
  assert.doesNotMatch(out, /cloister-do/);
});

test("emitCompose: a bundle that declares no state is given none, whatever its name", () => {
  // The retired rule gave the bundle named cloister-router a store by its name.
  const out = emitCompose(baseCluster());
  assert.doesNotMatch(out, /:\/data$/m);
  assert.doesNotMatch(out, /cloister-do/);
});

test("emitCompose: doBindPath → the state's directory under it, no named volume", () => {
  const out = emitCompose(statefulCluster(), new Map(), { doBindPath: "/host/data", exists: () => false });
  assert.match(out, /^ {6}- \/host\/data\/cloister-do:\/data$/m); // the state's directory, by its name
  assert.doesNotMatch(out, /- cloister-do:\/data/);                  // no named-volume mount
  assert.doesNotMatch(out, /^ {2}cloister-do:/m);                    // no top-level named volume
});

test("emitCompose: doBindPath with no exists function is refused", () => {
  assert.throws(
    () => emitCompose(statefulCluster(), new Map(), { doBindPath: "/host/data" }),
    /a bind root \(doBindPath\) is looked up, and the caller gave no exists function/,
  );
});

test("emitCompose: doBindPath where the retired rule's directory holds the store is refused, naming the mv", () => {
  // The retired rule kept the router's store in <bind>/cloister-router.
  const was = new Set(["/host/data/cloister-router"]);
  assert.throws(
    () => emitCompose(statefulCluster(), new Map(), { doBindPath: "/host/data", exists: (p) => was.has(p) }),
    /mv \/host\/data\/cloister-router \/host\/data\/cloister-do\)/,
  );
  // Moved, it starts on what it kept.
  const moved = new Set(["/host/data/cloister-do"]);
  const out = emitCompose(statefulCluster(), new Map(), { doBindPath: "/host/data", exists: (p) => moved.has(p) });
  assert.match(out, /^ {6}- \/host\/data\/cloister-do:\/data$/m);
});

// ── Where inputs run ─────────────────────────────────────────────────────
//
// One function reads an input's host for every reader (`inputHosts`, ADR-0089
// §5), and `cli/test/cluster/hosts.test.mjs` holds each of its readings. These
// hold what compose writes from it.

test("emitCompose: an input that names no host and has no bundle of its name labels no bundle", () => {
  // It runs outside the cluster. The gateway reaches it, and does not run it:
  // nothing places it there, whatever the gateway's tier (ADR-0089 §5,
  // amended 2026-12-08).
  const yaml = emitCompose(baseCluster({ inputs: [inputWithTenancy("orphan", {})] }));
  assert.doesNotMatch(yaml, /cloister\.colocated-inputs/);
});

// ── emitCompose: throws on tenancy violations ────────────────────────────

test("emitCompose: throws when an input's host is no bundle", () => {
  const cluster = baseCluster({
    inputs: [inputWithTenancy("ghost", { host: "phantom-bundle" })],
  });
  assert.throws(
    () => emitCompose(cluster),
    /input host problem.*\[inputs\.ghost\.tenancy\] host = "phantom-bundle", which is not a declared bundle/s,
  );
});

// ── emitCompose: YAML shape — current invariants ─────────────────────────

test("emitCompose: emits one service per external bundle", () => {
  const cluster = baseCluster();
  const yaml = emitCompose(cluster);
  assert.ok(yaml.includes("name: test"));
  assert.ok(yaml.includes("services:"));
  assert.ok(yaml.includes("  cloister-router:"));
  assert.ok(yaml.includes("    image: cloister:0.1"));
});

test("emitCompose: workerd-bundle kind does NOT emit a compose service (in-process)", () => {
  const cluster = baseCluster({
    bundles: [
      ...baseCluster().bundles,
      {
        name: "tool-bundle",
        description: "In-process Worker",
        tier: "cluster",
        holdsCredential: [],
        workerdServiceName: "",
        hypervisorRationale: "",
        kind: { workerd: { entryPoint: "src/bundles/tool/index.ts" } },
      },
    ],
  });
  const yaml = emitCompose(cluster);
  assert.ok(!yaml.includes("  tool-bundle:"), "workerd-bundle should not emit a compose service");
});

test("emitCompose: emits volumes block + a volume for the socket directory + the declared state's", () => {
  const yaml = emitCompose(statefulCluster());
  assert.ok(yaml.includes("volumes:"));
  assert.ok(yaml.includes("  uds-run-cloister-uds:"));
  assert.ok(yaml.includes("  cloister-do:"));
});

// ── emitCompose: a socket directory goes only to who binds or dials (ADR-0075 §4.1) ──

/**
 * Each bundle serves one port on the socket it is given, or none for "". Each
 * [from, to] pair is a connection to the port of `to`, and the env row on
 * `from` bound to it (ADR-0075 §9). A socket no connection reaches is exposed
 * to none.
 */
function socketCluster(sockets, edges) {
  const c = baseCluster();
  const router = c.bundles[0];
  const dialled = new Set(edges.map(([, to]) => to));
  c.bundles = Object.entries(sockets).map(([name, socket]) => ({
    ...router,
    name,
    workerdServiceName: "",
    ports: socket === "" ? [] : [{ name: "rpc", port: 0, socket, appProtocol: "art.http", expose: dialled.has(name) ? "cluster" : "none" }],
    kind: { external: { ...router.kind.external, env: [] } },
  }));
  const byName = new Map(c.bundles.map((b) => [b.name, b]));
  c.connections = edges.map(([from, to]) => {
    const binding = `${to.toUpperCase()}_SOCK`;
    const name = binding.toLowerCase().replaceAll("_", "-");
    byName.get(from).kind.external.env.push({ name: binding, value: "", connection: name, path: "", secret: "", secretKey: "" });
    return { from, name, appProtocol: "art.http", minStrength: "", targets: [{ env: "compose", bundle: to, port: "rpc" }] };
  });
  return c;
}
const mountsOf = (yaml, service) => {
  const block = new RegExp(`^  ${service}:\n((?:    .*\n|\n)*)`, "m").exec(yaml)?.[1] ?? "";
  return [...block.matchAll(/^      - (uds-[^\n]+)$/gm)].map((m) => m[1]);
};

test("emitCompose: a socket directory is mounted into its binder and its callers, and no one else", () => {
  const yaml = emitCompose(socketCluster(
    { target: "/run/s/target/t.sock", caller: "", bystander: "/run/s/bystander/b.sock", idle: "" },
    [["caller", "target"]],
  ));
  assert.deepEqual(mountsOf(yaml, "target"), ["uds-run-s-target:/run/s/target"]);
  assert.deepEqual(mountsOf(yaml, "caller"), ["uds-run-s-target:/run/s/target"]);
  assert.deepEqual(mountsOf(yaml, "bystander"), ["uds-run-s-bystander:/run/s/bystander"]);
  assert.deepEqual(mountsOf(yaml, "idle"), [], "a bundle that binds nothing and dials nothing mounts no socket directory");
  assert.match(yaml, /^  uds-run-s-target:\n    # \/run\/s\/target — held by target, caller$/m);
});

test("emitCompose: a directory inside another is its own volume", () => {
  const yaml = emitCompose(socketCluster({ outer: "/run/s/o.sock", inner: "/run/s/inner/i.sock" }, [["outer", "inner"]]));
  assert.deepEqual(mountsOf(yaml, "outer"), ["uds-run-s:/run/s", "uds-run-s-inner:/run/s/inner"]);
  assert.deepEqual(mountsOf(yaml, "inner"), ["uds-run-s-inner:/run/s/inner"]);
});

test("emitCompose: two directories that would share a volume name get different ones", () => {
  const yaml = emitCompose(socketCluster({ a: "/run/s-x/a.sock", b: "/run/s/x/b.sock" }, []));
  assert.notDeepEqual(mountsOf(yaml, "a").map((m) => m.split(":")[0]), mountsOf(yaml, "b").map((m) => m.split(":")[0]));
});

test("emitCompose: a socket path with no directory to mount is refused, and says which bundle", () => {
  for (const [path, why] of [["relative/x.sock", /not an absolute path/], ["/x.sock", /directly under \//], ["/run/a b/x.sock", /cannot carry/], ["/run/a:b/x.sock", /cannot carry/]]) {
    assert.throws(() => emitCompose(socketCluster({ odd: path }, [])), (e) => why.test(e.message) && /bundle "odd"/.test(e.message), path);
  }
});

test("emitCompose: with no socket and no state there is no `volumes:` key at all", () => {
  const yaml = emitCompose(socketCluster({ only: "" }, []));
  assert.doesNotMatch(yaml, /^volumes:/m);
});

test("emitCompose: with no socket and a bind-mounted state there is no `volumes:` key at all", () => {
  const cluster = socketCluster({ only: "" }, []);
  cluster.bundles[0].kind.external.state = "only-store";
  const yaml = emitCompose(cluster, new Map(), { doBindPath: "/srv/do", exists: () => false });
  assert.match(yaml, /^ {6}- \/srv\/do\/only-store:\/data$/m);
  assert.doesNotMatch(yaml, /^volumes:/m);
});

// ── emitCompose: the inputs that run in a bundle label it ────────────────

test("emitCompose: no inputs → no cloister.colocated-inputs label", () => {
  const yaml = emitCompose(baseCluster());
  assert.ok(!yaml.includes("cloister.colocated-inputs"));
});

test("emitCompose: single co-located input → emits one-name label", () => {
  const cluster = baseCluster({
    inputs: [inputWithTenancy("notme", IN_ROUTER)],
  });
  const yaml = emitCompose(cluster);
  assert.ok(yaml.includes('"cloister.colocated-inputs=notme"'));
});

test("emitCompose: multiple co-located inputs → comma-joined label", () => {
  const cluster = baseCluster({
    inputs: [
      inputWithTenancy("notme", IN_ROUTER),
      inputWithTenancy("identity-bridge", IN_ROUTER),
    ],
  });
  const yaml = emitCompose(cluster);
  assert.ok(yaml.includes('"cloister.colocated-inputs=notme,identity-bridge"'));
});

test("emitCompose: co-located inputs only appear in the bundle they're declared under", () => {
  // Add a second bundle; assert notme's label only attaches to cloister-router.
  const cluster = baseCluster({
    bundles: [
      ...baseCluster().bundles,
      {
        name: "mache",
        description: "Mache",
        tier: "cluster",
        holdsCredential: [],
        workerdServiceName: "",
        hypervisorRationale: "",
        kind: { external: { image: "mache:0.8", args: [], env: [] } },
      },
    ],
    inputs: [inputWithTenancy("notme", IN_ROUTER)],
  });
  const yaml = emitCompose(cluster);
  // Find the mache block + assert no cloister.colocated-inputs in it.
  const macheStart = yaml.indexOf("  mache:");
  const macheEnd = yaml.indexOf("\n  ", macheStart + 1);
  const macheBlock = yaml.slice(macheStart, macheEnd === -1 ? undefined : macheEnd);
  assert.ok(!macheBlock.includes("cloister.colocated-inputs"));
});

// ── emitCompose: header comment carries input count when populated ───────

test("emitCompose: header omits input-count line when no inputs", () => {
  const yaml = emitCompose(baseCluster());
  assert.ok(!yaml.includes("tenancy resolved per ADR-0030"));
});

test("emitCompose: header includes input-count line when inputs declared", () => {
  const cluster = baseCluster({
    inputs: [inputWithTenancy("notme", IN_ROUTER)],
  });
  const yaml = emitCompose(cluster);
  assert.ok(yaml.includes("1 input(s); each runs in its tenancy host, in the bundle of its name, or outside the cluster (ADR-0089 §5)"));
});

// ── Regression: pre-ADR-0030 single-tenant cluster.toml still emits ──────

test("regression: cluster with no inputs at all emits a valid compose body", () => {
  const cluster = baseCluster();
  const yaml = emitCompose(cluster);
  assert.ok(yaml.startsWith("# AUTO-GENERATED"));
  assert.ok(yaml.includes("services:"));
  assert.ok(yaml.includes("volumes:"));
  assert.ok(yaml.endsWith("\n"));
});

test("emitCompose: bundle without perTenant (or false) emits NO per-tenant label (back-compat)", () => {
  // Pre-cedcf3 cluster.toml: bundles have no perTenant field. Emitted
  // compose YAML stays unchanged — no spurious label.
  const yaml = emitCompose(baseCluster());
  assert.ok(!yaml.includes("cloister.per-tenant"));
});

// ── Output determinism (same input twice → same bytes) ───────────────────

test("emitCompose: deterministic — two emits produce byte-identical output", () => {
  const cluster = baseCluster({
    inputs: [inputWithTenancy("notme", IN_ROUTER)],
  });
  const a = emitCompose(cluster);
  const b = emitCompose(cluster);
  assert.equal(a, b);
});

// ── perTenant fanout (cedcf3 Phase 2 piece 2) ────────────────────────────

/**
 * Cluster fixture with one perTenant bundle + N tenantDispatch rows. The
 * router reaches tenant-app's socket port by one connection per binding the
 * rows name, each with one env row on the router, named for that binding
 * (ADR-0075 §9, §12).
 */
function perTenantCluster(tenants) {
  const bindings = [...new Set(tenants.map((t) => t.binding))];
  const connectionOf = (binding) => binding.toLowerCase().replaceAll("_", "-");
  return baseCluster({
    bundles: [
      {
        name: "cloister-router",
        description: "Router",
        tier: "hypervisor",
        holdsCredential: [],
        workerdServiceName: "cloister",
        hypervisorRationale: "test",
        perTenant: false,
        ports: [{ name: "rpc", port: 0, socket: "/run/cloister-uds/router.sock", appProtocol: "art.http", expose: "none" }],
        kind: {
          external: {
            image: "cloister:0.1", args: GATEWAY_ARGS,
            env: bindings.map((binding) => ({ name: binding, value: "", connection: connectionOf(binding), path: "", secret: "", secretKey: "" })),
          },
        },
      },
      {
        name: "tenant-app",
        description: "Per-tenant app",
        tier: "cluster",
        holdsCredential: [],
        workerdServiceName: "",
        hypervisorRationale: "",
        perTenant: true,
        ports: [{ name: "rpc", port: 0, socket: "/run/cloister-uds/tenant.sock", appProtocol: "art.http", expose: "cluster" }],
        kind: { external: { image: "cloister:0.1", args: [], env: [] } },
      },
    ],
    connections: bindings.map((binding) => ({
      from: "cloister-router", name: connectionOf(binding), appProtocol: "art.http", minStrength: "",
      targets: [{ env: "compose", bundle: "tenant-app", port: "rpc" }],
    })),
    routes: [
      {
        path: "/",
        kind: { tenantDispatch: { tenants } },
      },
    ],
  });
}

test("emitCompose: perTenant=true bundle fans out to one service per tenantDispatch row", () => {
  // A binding of its own per tenant: one that several tenants share names no
  // one tenant, and is refused (ADR-0075 §12, tested below).
  const yaml = emitCompose(perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP_ALICE" },
    { name: "bob",   mode: "path-prefix", matchValue: "/t/bob", binding: "T_APP_BOB" },
  ]));
  // Two service names derived from `<bundle>-<tenant>`.
  assert.match(yaml, /^ {2}tenant-app-alice:$/m);
  assert.match(yaml, /^ {2}tenant-app-bob:$/m);
  // The bare bundle name does NOT appear as a service.
  assert.doesNotMatch(yaml, /^ {2}tenant-app:$/m);
});

// Compose scopes what a file names by its project, the cluster's name, but for
// a `container_name`, which names the container on the whole engine: two
// clusters whose bundles share a name could not both run (ADR-0078 §7).
test("emitCompose: names no container, so compose names each one within the cluster's project", () => {
  const tenants = perTenantCluster([{ name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP" }]);
  for (const cluster of [baseCluster(), tenants]) {
    const { name, services } = readCompose(emitCompose(cluster));
    assert.equal(name, cluster.metadata.name);
    assert.ok(Object.keys(services).length > 0);
    for (const [service, spec] of Object.entries(services)) assert.equal("container_name" in spec, false, `${service} names its container`);
  }
});

test("emitCompose: perTenant labels + env", () => {
  const { services } = readCompose(emitCompose(perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP" },
  ])));
  const tenantOf = (service) => services[service].labels.filter((l) => /^cloister\.(tenant|dispatch-|per-tenant)/.test(l));
  assert.deepEqual(tenantOf("tenant-app-alice").sort(), [
    "cloister.dispatch-match=alice.example", "cloister.dispatch-mode=sni", "cloister.per-tenant=true", "cloister.tenant=alice",
  ]);
  for (const row of ["TENANT_ID=alice", "TENANT_MODE=sni", "TENANT_MATCH_VALUE=alice.example"]) {
    assert.ok(services["tenant-app-alice"].environment.includes(row), row);
  }
  // The bundle that dispatches to her instance runs once, and is no tenant's.
  assert.deepEqual(tenantOf("cloister-router"), []);
});

test("emitCompose: perTenant containers do NOT bind host ports (avoid collision)", () => {
  // Per-tenant instances must NOT each bind the same host port —
  // collision would prevent docker compose up. Operators add explicit
  // per-tenant ports via a compose overlay if they want TCP exposure.
  const withPort = perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP" },
  ]);
  withPort.bundles.find((b) => b.name === "tenant-app").ports.push({ name: "http", port: 9000, appProtocol: "art.http", expose: "cluster" });
  const yaml = emitCompose(withPort);
  const aliceIdx = yaml.indexOf("tenant-app-alice:");
  // Without the service there is no block, and the check below holds of nothing.
  assert.ok(aliceIdx >= 0, `tenant-app-alice is a service:\n${yaml}`);
  const nextSvcIdx = yaml.indexOf("\nvolumes:", aliceIdx);
  const aliceBlock = yaml.slice(aliceIdx, nextSvcIdx);
  assert.ok(!aliceBlock.includes("ports:"), `tenant-app-alice block should not have ports: \n${aliceBlock}`);
});

test("emitCompose: a perTenant bundle no tenant reaches is refused, not run as one container", () => {
  // The parser refuses it in every cluster it reads (per-tenant-placements.test.mjs).
  // The emitter asks by the same function, so no caller is given one container
  // for a bundle that declares one per tenant.
  const cluster = perTenantCluster([{ name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP" }]);
  cluster.bundles[0].kind.external.env = [];
  cluster.connections = [];
  cluster.routes = [];
  assert.throws(() => emitCompose(cluster), {
    message:
      'bundle "tenant-app" is perTenant, and no tenant reaches it in env "compose", so it would run as one instance. ' +
      "A tenant reaches it when its tenantDispatch row's binding names an env row bound to a connection to the bundle: " +
      "no such env row is declared, and there is no tenantDispatch row. Give the bundle a tenant, or remove perTenant (ADR-0078 §6)",
  });
});

test("emitCompose: a binding several tenants share names no one tenant, and its connection is refused (ADR-0075 §12)", () => {
  // Two tenant rows share `binding = "T_APP"`, so the one env row bound to
  // the router's connection names two tenants, and there is no one socket
  // to hand the router: each tenant's instance binds in a directory of its
  // own. This used to fall back to the bundle's declared socket, which no
  // instance binds. Now the connection is unaddressed, and refused by name.
  assert.throws(() => emitCompose(perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP" },
    { name: "bob",   mode: "path-prefix", matchValue: "/t/bob", binding: "T_APP" },
  ])), /connection "t-app" \(cloister-router → tenant-app\) for env "compose" cannot be addressed: "tenant-app" runs as one instance per tenant, and connection "t-app" names no one tenant: its env row "T_APP" is the binding of 2 tenantDispatch rows \(alice, bob\)\. Give each tenant a binding of its own/);
});

// ── cedcf3 Phase 3: per-tenant socket fanout + connection env rewriting ──

test("emitCompose: per-tenant binding shape → the gateway's address flag names the tenant's socket", () => {
  // Operator declares one connection + one dispatch row per tenant, using
  // distinct bindings (T_APP_ALICE, T_APP_BOB). The one env row bound to
  // each connection is the binding of exactly one dispatch row, so the
  // gateway's address for it is a per-tenant socket:
  // /run/cloister-uds/tenant.sock → /run/cloister-uds/alice/tenant.sock
  // (and bob/tenant.sock), given on workerd's command line (ADR-0075 §14).
  const cluster = perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP_ALICE" },
    { name: "bob",   mode: "path-prefix", matchValue: "/t/bob", binding: "T_APP_BOB" },
  ]);
  const yaml = emitCompose(cluster);
  const routerIdx = yaml.indexOf("cloister-router:");
  const firstTenantIdx = yaml.indexOf("\n  tenant-app-", routerIdx);
  const routerBlock = yaml.slice(routerIdx, firstTenantIdx);
  assert.ok(routerBlock.includes('"--external-addr=cloister.T_APP_ALICE=unix:/run/cloister-uds/alice/tenant.sock"'),
    `T_APP_ALICE should resolve to alice's socket:\n${routerBlock}`);
  assert.ok(routerBlock.includes('"--external-addr=cloister.T_APP_BOB=unix:/run/cloister-uds/bob/tenant.sock"'),
    `T_APP_BOB should resolve to bob's socket:\n${routerBlock}`);
  // The gateway's connections are bindings, not variables. Its variables name
  // the authority of each address, a socket's localhost, and the service
  // itself (ADR-0075 §18).
  assert.deepEqual(readCompose(yaml).services["cloister-router"].environment, [
    `${GATEWAY_BINDINGS.authorities}=${JSON.stringify({ T_APP_ALICE: "localhost", T_APP_BOB: "localhost" })}`,
    `${GATEWAY_BINDINGS.names}=cloister-router`,
  ]);
});

test("emitCompose: per-tenant container gets TENANT_SOCKET env matching the derived path", () => {
  // The per-tenant container needs to know where to bind its UDS
  // server so the router can reach it at the same path through the
  // shared cloister-uds volume.
  const yaml = emitCompose(perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP" },
  ]));
  const aliceIdx = yaml.indexOf("tenant-app-alice:");
  const nextSvcIdx = yaml.indexOf("\nvolumes:", aliceIdx);
  const aliceBlock = yaml.slice(aliceIdx, nextSvcIdx);
  assert.ok(aliceBlock.includes('"TENANT_SOCKET=/run/cloister-uds/alice/tenant.sock"'),
    `tenant-app-alice block should declare TENANT_SOCKET:\n${aliceBlock}`);
});

test("emitCompose: a per-tenant instance mounts its tenant's state, <state>-<tenant>, at /data", () => {
  // A perTenant bundle that declares state keeps one per tenant
  // (ADR-0078 §4), so each tenant's SQLite/Dolt state is isolated and
  // offboarded by removing one volume, `<project>_<state>-<tenant>`.
  const cluster = perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP_ALICE" },
    { name: "bob",   mode: "path-prefix", matchValue: "/t/bob", binding: "T_APP_BOB" },
  ]);
  cluster.bundles[1].kind.external.state = "cloister-do-tenant-app";
  const yaml = emitCompose(cluster);
  // Each per-tenant block declares its own volume mount.
  const aliceIdx = yaml.indexOf("tenant-app-alice:");
  const bobIdx = yaml.indexOf("tenant-app-bob:");
  const volumesIdx = yaml.indexOf("\nvolumes:");
  const aliceBlock = yaml.slice(aliceIdx, bobIdx);
  const bobBlock = yaml.slice(bobIdx, volumesIdx);
  assert.ok(aliceBlock.includes("- cloister-do-tenant-app-alice:/data\n"),
    `alice should mount her tenant's state:\n${aliceBlock}`);
  assert.ok(bobBlock.includes("- cloister-do-tenant-app-bob:/data\n"),
    `bob should mount his tenant's state:\n${bobBlock}`);
  // Top-level volumes: block declares each tenant's state exactly once.
  const volumesBlock = yaml.slice(volumesIdx);
  assert.equal(volumesBlock.split("\n  cloister-do-tenant-app-alice:\n").length, 2);
  assert.equal(volumesBlock.split("\n  cloister-do-tenant-app-bob:\n").length, 2);
  assert.doesNotMatch(volumesBlock, /^ {2}cloister-do-tenant-app:$/m, "the bundle's own name keeps nothing: its tenants do");
});

test("emitCompose: a per-tenant instance of a bundle that declares no state is given none", () => {
  // The retired rule gave every tenant's instance a store, whether the
  // bundle kept anything or not.
  const yaml = emitCompose(perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP_ALICE" },
  ]));
  assert.doesNotMatch(yaml, /:\/data$/m, `no instance should be given state:\n${yaml}`);
  assert.ok(!yaml.includes("cloister-do"), `no state volume should be declared:\n${yaml}`);
});

test("emitCompose: a bundle that is not perTenant keeps one state, not one per tenant", () => {
  const yaml = emitCompose(statefulCluster());
  assert.ok(!yaml.includes("cloister-do-"), `single-emission should not declare per-tenant volumes:\n${yaml}`);
});

test("emitCompose: one state kept by two services is refused", () => {
  // A tenant's state, "<state>-<tenant>", can spell another bundle's.
  const cluster = perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP_ALICE" },
  ]);
  cluster.bundles[0].kind.external.state = "store-alice";
  cluster.bundles[1].kind.external.state = "store";
  assert.throws(
    () => emitCompose(cluster),
    /services "cloister-router" and "tenant-app-alice" would both keep state "store-alice"/,
  );
});

test("emitCompose: a tenant's socket keeps the bundle's file name, whatever that name is", () => {
  // The tenant is a directory, not a tag in the file name, so a socket
  // with no extension needs no special case.
  const cluster = perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP_ALICE" },
  ]);
  // The port the connection targets.
  cluster.bundles.find((b) => b.name === "tenant-app").ports[0].socket = "/run/cloister-uds/bare";
  const yaml = emitCompose(cluster);
  assert.ok(yaml.includes('"--external-addr=cloister.T_APP_ALICE=unix:/run/cloister-uds/alice/bare"'), yaml);
  assert.ok(yaml.includes('"TENANT_SOCKET=/run/cloister-uds/alice/bare"'), "TENANT_SOCKET is the path the gateway's flag names");
});

test("emitCompose: each tenant's instance mounts its own socket directory and no other tenant's", () => {
  const cluster = perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP_ALICE" },
    { name: "bob",   mode: "path-prefix", matchValue: "/t/bob", binding: "T_APP_BOB" },
  ]);
  const yaml = emitCompose(cluster);
  assert.deepEqual(mountsOf(yaml, "tenant-app-alice"), ["uds-run-cloister-uds-alice:/run/cloister-uds/alice"]);
  assert.deepEqual(mountsOf(yaml, "tenant-app-bob"), ["uds-run-cloister-uds-bob:/run/cloister-uds/bob"]);
  assert.deepEqual(mountsOf(yaml, "cloister-router"), [
    "uds-run-cloister-uds:/run/cloister-uds",
    "uds-run-cloister-uds-alice:/run/cloister-uds/alice",
    "uds-run-cloister-uds-bob:/run/cloister-uds/bob",
  ]);
});

test("emitCompose: a tenant name that cannot be a directory is refused", () => {
  for (const name of ["a/b", "..", "a b"]) {
    assert.throws(() => emitCompose(perTenantCluster([{ name, mode: "sni", matchValue: "x.example", binding: "T_APP" }])), /cannot name a socket directory/, name);
  }
});

// ── ADR-0038: derive bundle image from a linked input's packages[].oci ────

function ociCluster(image, inputName = "mache") {
  return baseCluster({
    bundles: [{
      name: "mache", description: "mache code intel", tier: "cluster",
      holdsCredential: [], workerdServiceName: "", hypervisorRationale: "",
      kind: { external: { image, args: [], env: [] } },
    }],
    // no host → the bundle of the input's own name (inputHosts, ADR-0089 §5)
    inputs: [inputWithTenancy(inputName, {})],
  });
}

test("emitCompose: operator ext.image wins over a linked input's oci (ADR-0038)", () => {
  const oci = new Map([["mache", { identifier: "ghcr.io/org/mache", version: "0.13.0" }]]);
  const yaml = emitCompose(ociCluster("mache:0.9.0-operator-pin"), oci);
  assert.ok(yaml.includes("image: mache:0.9.0-operator-pin"), "operator image must win");
  assert.ok(!yaml.includes("ghcr.io/org/mache"), "oci must not override an operator image");
});

test("emitCompose: empty ext.image derives identifier:version from oci", () => {
  const oci = new Map([["mache", { identifier: "ghcr.io/org/mache", version: "0.13.0" }]]);
  const yaml = emitCompose(ociCluster(""), oci);
  assert.ok(yaml.includes("image: ghcr.io/org/mache:0.13.0"));
});

test("emitCompose: empty ext.image + digest-pinned oci derives identifier@digest", () => {
  const digest = `sha256:${"a".repeat(64)}`;
  const oci = new Map([["mache", { identifier: "ghcr.io/org/mache", version: "", digest }]]);
  const yaml = emitCompose(ociCluster(""), oci);
  assert.ok(yaml.includes(`image: ghcr.io/org/mache@${digest}`));
});

test("emitCompose: the image a producer names for the bundle comes before the one its inputs name", () => {
  const oci = new Map([["mache", { identifier: "ghcr.io/org/first-artifact", version: "0.13.0" }]]);
  const ociByBundle = new Map([["mache", { identifier: "ghcr.io/org/for-the-bundle", version: "0.13.0" }]]);
  assert.equal(readCompose(emitCompose(ociCluster(""), oci, { ociByBundle })).services.mache.image, "ghcr.io/org/for-the-bundle:0.13.0");
});

test("emitCompose: empty ext.image + no oci → blank image (loud warn, no silent default)", () => {
  const yaml = emitCompose(ociCluster(""), new Map());
  // Compose refuses it: `service "…" has neither an image nor a build context`.
  assert.match(yaml, /^ {4}image: ""$/m, "image present but empty — compose up fails, not the emitter");
});

test("emitCompose: a bundle's image is each of its instances', named once in the header where no digest pins it, and warned of once where there is none", () => {
  const run = (image) => {
    const cluster = perTenantCluster([
      { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP_ALICE" },
      { name: "bob", mode: "path-prefix", matchValue: "/t/bob", binding: "T_APP_BOB" },
    ]);
    bundleIn(cluster, "tenant-app").kind.external.image = image;
    const warned = [];
    const yaml = emitCompose(cluster, new Map(), { warn: (line) => warned.push(line) });
    const { services } = readCompose(yaml);
    return { images: ["tenant-app-alice", "tenant-app-bob"].map((name) => services[name].image), named: headerOf(yaml).filter((line) => line.startsWith("  - ")), warned };
  };
  assert.deepEqual(run("cloister:0.1"), { images: ["cloister:0.1", "cloister:0.1"], named: ["  - cloister:0.1 (cloister-router, tenant-app-alice, tenant-app-bob)"], warned: [] });
  const none = run("");
  assert.deepEqual([none.images, none.named, none.warned.length], [["", ""], ["  - cloister:0.1 (cloister-router)"], 1]);
  assert.match(none.warned[0], /^emit-compose: bundle "tenant-app" has no image — no operator ext\.image and no packages\[\]\.oci from an input that runs in it \(none\)\./);
});

test("emitCompose: two inputs that run in an image-less bundle and name two images derive neither, and the warning names both", () => {
  // A bundle runs one image. Taking the first input declared would make the
  // image depend on the order of [inputs.*] tables (ADR-0089 §5, amended
  // 2026-12-08).
  const cluster = ociCluster("");
  cluster.inputs = [inputWithTenancy("mache", {}), inputWithTenancy("helper", { host: "mache" })];
  const oci = new Map([
    ["mache", { identifier: "ghcr.io/org/mache", version: "0.13.0" }],
    ["helper", { identifier: "ghcr.io/org/helper", version: "1.0.0" }],
  ]);
  const warned = [];
  const yaml = emitCompose(cluster, oci, { warn: (m) => warned.push(m) });
  assert.match(yaml, /^ {4}image: ""$/m, "neither image is chosen");
  assert.equal(warned.length, 1);
  assert.match(warned[0], /the inputs that run in it name 2 images \(mache: ghcr\.io\/org\/mache:0\.13\.0; helper: ghcr\.io\/org\/helper:1\.0\.0\)/);
});

test("emitCompose: two inputs that run in a bundle and name one image derive it", () => {
  const cluster = ociCluster("");
  cluster.inputs = [inputWithTenancy("mache", {}), inputWithTenancy("helper", { host: "mache" })];
  const same = { identifier: "ghcr.io/org/mache", version: "0.13.0" };
  const yaml = emitCompose(cluster, new Map([["mache", same], ["helper", { ...same }]]));
  assert.ok(yaml.includes("image: ghcr.io/org/mache:0.13.0"));
});

test("emitCompose: no ociByInput arg → operator image verbatim (back-compat)", () => {
  const yaml = emitCompose(ociCluster("mache:0.13.0"));
  assert.ok(yaml.includes("image: mache:0.13.0"));
});

test("every socket directory's volume is tmpfs with mode 1777, for bundles that do not share a uid", () => {
  // cloister-047b06. A default local volume is root:root 0755, and the bundles
  // that bind sockets in one run as 65532 (rosary, cloister-router), 1000
  // (notme's images) and a named user (mache). No single owner to chown to, so
  // the directory needs /tmp semantics: any uid may create, only the owner may
  // remove. And it does not survive a restart, where a socket left behind
  // refuses the next bind. The emitter once said "tmpfs is fine" while it
  // wrote a plain local volume, and rosary died on `Permission denied` at
  // every `cluster:up`.
  const { volumes } = readCompose(emitCompose(socketCluster(
    { target: "/run/s/target/t.sock", caller: "", other: "/run/s/other/o.sock" },
    [["caller", "target"]],
  )));
  const forgotten = { driver: "local", driver_opts: { type: "tmpfs", device: "tmpfs", o: "mode=1777" } };
  assert.deepEqual(volumes, { "uds-run-s-target": forgotten, "uds-run-s-other": forgotten });
});

// ── emitCompose: a network per connection carried over HTTP (ADR-0075 §6) ──

/**
 * Each [from, to] pair is a connection to the port `to` serves at the number
 * it is given, and the env row on `from` bound to it (ADR-0075 §9). A bundle
 * no connection reaches declares no port.
 */
function httpCluster(bundles, edges) {
  const c = baseCluster();
  const router = c.bundles[0];
  const dialled = new Set(edges.map(([, to]) => to));
  c.bundles = Object.entries(bundles).map(([name, port]) => ({
    ...router,
    name,
    workerdServiceName: "",
    ports: dialled.has(name) ? [{ name: "http", port, appProtocol: "art.http", expose: "cluster" }] : [],
    kind: { external: { ...router.kind.external, env: [] } },
  }));
  const byName = new Map(c.bundles.map((b) => [b.name, b]));
  c.connections = edges.map(([from, to]) => {
    const binding = `${to.toUpperCase().replace(/-/g, "_")}_URL`;
    const name = binding.toLowerCase().replaceAll("_", "-");
    byName.get(from).kind.external.env.push({ name: binding, value: "", connection: name, path: "", secret: "", secretKey: "" });
    return { from, name, appProtocol: "art.http", minStrength: "", targets: [{ env: "compose", bundle: to, port: "http" }] };
  });
  return c;
}
const serviceBlock = (yaml, service) => new RegExp(`^  ${service}:\\n((?:    .*\\n|\\n)*)`, "m").exec(yaml)?.[1] ?? "";
const networksOf = (yaml, service) => /^    networks:\n((?:      - .*\n)*)/m.exec(serviceBlock(yaml, service))?.[1].trim().split("\n").map((l) => l.replace(/^\s*- /, "")) ?? [];
/** `cluster` with bundle `name` serving `ports`, each [name, number, expose], on loopback alone, where its args tell it to (ADR-0091). */
const onLoopback = (cluster, name, ports) => {
  const b = cluster.bundles.find((x) => x.name === name);
  b.ports = ports.map(([port, number, expose = "cluster"]) => ({ name: port, port: number, appProtocol: "art.http", expose, loopbackOnly: true }));
  b.kind.external.args = ports.map(([port]) => `--listen=\${CLOISTER_ADDR_${port}}`);
  return cluster;
};

test("emitCompose: a connection over HTTP gets a network of its two ends, and everyone else a network alone", () => {
  const yaml = emitCompose(httpCluster({ a: 0, b: 0, web: 8080, idle: 0 }, [["a", "web"], ["b", "web"]]));
  assert.deepEqual(networksOf(yaml, "a"), ["inside.a.web"]);
  assert.deepEqual(networksOf(yaml, "b"), ["inside.b.web"], "two callers of one target do not share a network with each other");
  assert.deepEqual(networksOf(yaml, "web"), ["inside.a.web", "inside.b.web"]);
  assert.deepEqual(networksOf(yaml, "idle"), ["inside.idle"], "a service on no connection is not left on the shared default network");
  // No service here calls a host outside, so every network is one the engine gives no way out.
  const internal = '    driver: bridge\n    internal: true\n    enable_ipv6: false\n    driver_opts:\n      com.docker.network.bridge.inhibit_ipv4: "true"\n';
  assert.equal(yaml.split("\nnetworks:\n")[1], `  inside.a.web:\n    # a → web\n${internal}  inside.b.web:\n    # b → web\n${internal}  inside.idle:\n    # idle alone\n${internal}`);
  assert.match(serviceBlock(yaml, "a"), /"WEB_URL=http:\/\/web:8080"/);
});

const withPorts = (cluster, name, ports) => {
  cluster.bundles.find((b) => b.name === name).ports = ports.map(([portName, port, expose]) => ({ name: portName, port, appProtocol: "art.http", expose }));
  return cluster;
};

test("emitCompose: only a port declared `edge` is published, and on the host's loopback", () => {
  const yaml = emitCompose(withPorts(httpCluster({ web: 8080 }, []), "web", [["http", 8080, "edge"], ["admin", 9090, "cluster"], ["metrics", 9100, "edge"]]));
  assert.deepEqual(readCompose(yaml).services.web.ports, ["127.0.0.1:8080:8080", "127.0.0.1:9100:9100"]);
});

test("emitCompose: the file says of each TCP port it does not publish how it is exposed, and nothing of one it does, or of a socket", () => {
  const cluster = withPorts(httpCluster({ web: 8080 }, []), "web", [["http", 8080, "cluster"], ["debug", 9000, "none"], ["admin", 9090, ""], ["open", 9100, "edge"]]);
  cluster.bundles[0].ports.push({ name: "rpc", port: 0, socket: "/run/web/web.sock", appProtocol: "art.http", expose: "cluster" });
  assert.deepEqual(serviceBlock(emitCompose(cluster), "web").split("\n").filter((line) => line.includes("# not published")), [
    '    # not published: port "http" (8080) is exposed "cluster", so it is reached through the connections to this bundle only. expose = "edge" publishes it on 127.0.0.1',
    '    # not published: port "debug" (9000) is exposed "none", so no connection reaches it. expose = "edge" publishes it on 127.0.0.1',
    '    # not published: port "admin" (9090) is exposed "none", so no connection reaches it. expose = "edge" publishes it on 127.0.0.1',
  ]);
});

test("emitCompose: a tenant instance's edge port is refused by name: one host port cannot serve every tenant's instance", () => {
  const cluster = perTenantCluster([{ name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_APP" }]);
  // Added beside the socket port the router's connection targets.
  cluster.bundles.find((b) => b.name === "tenant-app").ports.push({ name: "http", port: 8080, appProtocol: "art.http", expose: "edge" });
  assert.throws(
    () => emitCompose(cluster),
    /^Error: emit-compose: bundle "tenant-app" is perTenant and declares port "http" with expose = "edge", and one host port cannot serve every tenant's instance\. Reach the tenants through the bundle that dispatches to them, or declare the port expose = "cluster" \(ADR-0078\)$/,
  );
});

test("emitCompose: a network is named for its ends with a dot between them, which no end has in its name, so no two pairs share one", () => {
  const yaml = emitCompose(httpCluster({ "a-b": 0, c: 80, a: 0, "b-c": 80, "b-c-2": 80 }, [["a-b", "c"], ["a", "b-c"], ["a", "b-c-2"]]));
  assert.deepEqual(networksOf(yaml, "c"), ["inside.a-b.c"]);
  assert.deepEqual(networksOf(yaml, "b-c"), ["inside.a.b-c"]);
  assert.deepEqual(networksOf(yaml, "b-c-2"), ["inside.a.b-c-2"]);
  assert.deepEqual(networksOf(yaml, "a-b"), ["inside.a-b.c"]);
  assert.deepEqual(networksOf(yaml, "a"), ["inside.a.b-c", "inside.a.b-c-2"]);
});

// ── emitCompose: the gateway's connections are workerd's flags (ADR-0075 §14) ──

/** `cluster` with bundle `name` made the gateway: the Worker "cloister", running the image's command. */
const asGateway = (cluster, name, args = GATEWAY_ARGS) => {
  const b = cluster.bundles.find((x) => x.name === name);
  b.workerdServiceName = "cloister";
  b.kind.external.args = args;
  return cluster;
};
const commandOf = (yaml, service) => [...(/^    command:\n((?:      - .*\n)*)/m.exec(serviceBlock(yaml, service))?.[1] ?? "").matchAll(/^      - (.*)$/gm)].map((m) => JSON.parse(m[1]));

test("emitCompose: the gateway's connection to a network peer is an address flag after its command, not a variable", () => {
  const yaml = emitCompose(asGateway(httpCluster({ gw: 8787, web: 8080 }, [["gw", "web"]]), "gw"));
  // The service is named for the Worker and the binding (ADR-0075 §14).
  assert.deepEqual(commandOf(yaml, "gw"), [...GATEWAY_ARGS, "--external-addr=cloister.WEB_URL=web:8080"]);
  // Its variables name the authority of the address, and the service itself (ADR-0075 §18).
  assert.deepEqual(readCompose(yaml).services.gw.environment, [`${GATEWAY_BINDINGS.authorities}=${JSON.stringify({ WEB_URL: "web:8080" })}`, `${GATEWAY_BINDINGS.names}=gw`]);
  assert.deepEqual(networksOf(yaml, "gw"), ["inside.gw.web"], "the flag names the peer on the network the connection is");
});

test("emitCompose: the gateway's connection to a socket is a unix: address", () => {
  const yaml = emitCompose(asGateway(socketCluster({ gw: "/run/s/gw/gw.sock", target: "/run/s/target/t.sock" }, [["gw", "target"]]), "gw"));
  assert.deepEqual(commandOf(yaml, "gw"), [...GATEWAY_ARGS, "--external-addr=cloister.TARGET_SOCK=unix:/run/s/target/t.sock"]);
  assert.deepEqual(mountsOf(yaml, "gw"), ["uds-run-s-gw:/run/s/gw", "uds-run-s-target:/run/s/target"]);
});

// ── emitCompose: a port a program serves on loopback alone (ADR-0091) ──

/** What each service of the file is started after, by its name, where it names one. */
const startedAfter = (yaml) => Object.fromEntries(Object.entries(readCompose(yaml).services).flatMap(([name, { depends_on: after }]) => (after === undefined ? [] : [[name, after]])));

test("emitCompose: the host of a Worker is started after each service that answers to a name its workerd is given, and no other service waits (ADR-0075 §23)", () => {
  // `web` dials `db` too, and its program looks names up as it is written to.
  const edges = [["gw", "web"], ["gw", "tool"], ["gw", "db"], ["web", "db"], ["gw", "inner"]];
  const cluster = asHosted(asGateway(onLoopback(httpCluster({ gw: 8787, web: 8080, tool: 7532, db: 9000, inner: 9001 }, edges), "tool", [["http", 7532]]), "gw"), "inner", "gw");
  const yaml = emitCompose(cluster);
  // The relay presents the bundle's port, and answers to its name. A Worker
  // inside the host's workerd is reached by no address.
  assert.deepEqual(startedAfter(yaml), { gw: ["db", "tool.http", "web"] });
  assert.match(serviceBlock(yaml, "gw"), /^    # Started after these, whose names its workerd looks up once, as it starts \(ADR-0075 §23\)\.\n    depends_on:\n      - db\n      - tool\.http\n      - web\n/m);
  // Two connections to one bundle are one name.
  const twice = asGateway(httpCluster({ gw: 8787, web: 8080 }, [["gw", "web"]]), "gw");
  twice.connections.push({ ...twice.connections[0], name: "again" });
  twice.bundles[0].kind.external.env.push({ ...twice.bundles[0].kind.external.env[0], name: "AGAIN", connection: "again" });
  assert.deepEqual(startedAfter(emitCompose(twice)), { gw: ["web"] });
  // One reached by its socket's path, and none at all.
  assert.deepEqual(startedAfter(emitCompose(asGateway(socketCluster({ gw: "/run/s/gw/gw.sock", target: "/run/s/target/t.sock" }, [["gw", "target"]]), "gw"))), {});
  assert.deepEqual(startedAfter(emitCompose(asGateway(httpCluster({ gw: 8787, web: 8080 }, []), "gw"))), {});
});

test("emitCompose: hosts whose Workers dial one another by name are refused, since neither can be started first; a socket's path waits for nothing (ADR-0075 §23)", () => {
  // `api` is a workerd of its own.
  const both = (edges) => {
    const cluster = asGateway(httpCluster({ api: 8080, gw: 8787, web: 9000 }, edges), "gw");
    const api = cluster.bundles.find(({ name }) => name === "api");
    api.workerdServiceName = "api";
    api.kind.external.args = ["serve", "config.capnp"];
    return cluster;
  };
  assert.deepEqual(startedAfter(emitCompose(both([["gw", "api"], ["api", "web"]]))), { api: ["web"], gw: ["api"] });
  // `web` is no host of a Worker, so it may dial one that dials it.
  assert.deepEqual(startedAfter(emitCompose(both([["gw", "web"], ["web", "gw"]]))), { gw: ["web"] });
  const round = both([["gw", "api"], ["api", "gw"]]);
  assert.throws(() => emitCompose(round), new Error(
    "emit-compose: api → gw → api: each of these is started after the next, whose name its workerd looks up once, as it starts, so there is no order to start them in (ADR-0075 §23). " +
      "A port served on a unix socket (`socket` on its [[bundles.ports]] row) is dialled by its path, and is waited for by nothing",
  ));
  const [port] = round.bundles.find(({ name }) => name === "gw").ports;
  Object.assign(port, { port: 0, socket: "/run/s/gw/gw.sock" });
  assert.deepEqual(startedAfter(emitCompose(round)), { gw: ["api"] });
});

test("emitCompose: a relay presents a port its program serves on loopback alone, and holds the bundle's network namespace", () => {
  const cluster = asGateway(onLoopback(httpCluster({ gw: 8787, api: 0, tool: 7532 }, [["gw", "tool"], ["api", "tool"]]), "tool", [["http", 7532]]), "gw");
  const { services } = readCompose(emitCompose(cluster));
  // It runs the gateway's image, and is on the network of each connection to
  // the bundle, under the bundle's name.
  assert.deepEqual(services["tool.http"], {
    image: "cloister:0.1",
    pull_policy: "never",
    labels: [
      "cloister.bundle=tool",
      "cloister.relay=http",
      'cloister.description=cloister:0.1 — presents port "http" of "tool", which its program serves on loopback alone (ADR-0091)',
    ],
    cap_drop: ["ALL"],
    security_opt: ["no-new-privileges:true"],
    command: ["serve", RELAY_CONFIG, "--socket-addr=port=0.0.0.0:7532", "--external-addr=program=127.0.0.1:7533"],
    networks: { "inside.api.tool": { aliases: ["tool"] }, "inside.gw.tool": { aliases: ["tool"] } },
  });
  // The bundle's own container joins it, and is told the loopback address the relay dials.
  const { network_mode, networks, ports, command } = services.tool;
  assert.deepEqual({ network_mode, networks, ports, command }, { network_mode: "service:tool.http", networks: undefined, ports: undefined, command: ["--listen=127.0.0.1:7533"] });
  // A peer reaches the port as any other: by the bundle's name, at the port's number.
  assert.deepEqual(services.gw.command, [...GATEWAY_ARGS, "--external-addr=cloister.TOOL_URL=tool:7532"]);
  assert.deepEqual(services.api.environment, ["TOOL_URL=http://tool:7532"]);
});

test("emitCompose: each port of a bundle served on loopback alone has a relay, in the network namespace the first one holds", () => {
  const cluster = asGateway(onLoopback(httpCluster({ gw: 0, tool: 0 }, []), "tool", [["http", 8080], ["admin", 8081, "edge"], ["debug", 9000, "none"]]), "gw");
  bundleIn(cluster, "tool").kind.external.image = "tool:1";
  const yaml = emitCompose(cluster);
  const { services } = readCompose(yaml);
  // No peer reaches the port exposed to none, so it has no relay.
  assert.deepEqual(Object.keys(services), ["gw", "tool", "tool.http", "tool.admin"]);
  // Each runs the gateway's image, and the header names it with the others that do (ADR-0083).
  assert.deepEqual(headerOf(yaml).filter((line) => line.startsWith("  - ")), ["  - cloister:0.1 (gw, tool.http, tool.admin)", "  - tool:1 (tool)"]);
  assert.deepEqual(["tool", "tool.http", "tool.admin"].map((name) => services[name].network_mode), ["service:tool.http", undefined, "service:tool.http"]);
  // Each program's number is the next one up that no port of the bundle has,
  // and a port with no relay keeps its own.
  assert.deepEqual(services.tool.command, ["--listen=127.0.0.1:8082", "--listen=127.0.0.1:8083", "--listen=127.0.0.1:9000"]);
  assert.deepEqual(["tool.http", "tool.admin"].map((name) => services[name].command.slice(2)), [
    ["--socket-addr=port=0.0.0.0:8080", "--external-addr=program=127.0.0.1:8082"],
    ["--socket-addr=port=0.0.0.0:8081", "--external-addr=program=127.0.0.1:8083"],
  ]);
  // What is a container's on a network is the namespace holder's: the
  // networks, and the port the bundle declares `edge`, whichever relay serves it.
  assert.deepEqual(["tool", "tool.http", "tool.admin"].map((name) => services[name].networks), [undefined, { "published.tool": { aliases: ["tool"] } }, undefined]);
  assert.deepEqual(["tool", "tool.http", "tool.admin"].map((name) => services[name].ports), [undefined, ["127.0.0.1:8081:8081"], undefined]);
});

test("emitCompose: each tenant's instance has a relay of its own", () => {
  const cluster = perTenantCluster([
    { name: "alice", mode: "sni", matchValue: "alice.example", binding: "T_ALICE" },
    { name: "bob", mode: "sni", matchValue: "bob.example", binding: "T_BOB" },
  ]);
  const app = cluster.bundles.find((b) => b.name === "tenant-app");
  app.ports.push({ name: "http", port: 8080, appProtocol: "art.http", expose: "cluster", loopbackOnly: true });
  app.kind.external.args = ["--listen=${CLOISTER_ADDR_http}"];
  const { services } = readCompose(emitCompose(cluster));
  for (const instance of ["tenant-app-alice", "tenant-app-bob"]) {
    assert.equal(services[instance].network_mode, `service:${instance}.http`);
    assert.deepEqual(services[`${instance}.http`].networks, { [`inside.${instance}`]: { aliases: [instance] } });
  }
});

test("emitCompose: a relay runs the image of the gateway's host, so a cluster with no gateway is refused one", () => {
  assert.throws(
    () => emitCompose(onLoopback(httpCluster({ tool: 7532 }, []), "tool", [["http", 7532]])),
    new Error('emit-compose: bundle "tool" serves port "http" on loopback alone (loopbackOnly), and compose presents it with a relay that runs the image of the bundle that runs the gateway\'s Worker. No bundle of this cluster does (ADR-0091)'),
  );
});

/** `cluster` with bundle `name` made a Worker inside `host`'s workerd (ADR-0089 §3): no image, and one port with no number. */
const asHosted = (cluster, name, host) => {
  const b = cluster.bundles.find((x) => x.name === name);
  b.workerdServiceName = name;
  b.kind = { workerd: { entryPoint: "", host, env: [] } };
  b.ports = [{ name: "http", port: 0, socket: "", appProtocol: "art.http", expose: "cluster" }];
  return cluster;
};

test("emitCompose: a Worker inside the gateway's workerd has no service, and the connection to it no address and no network", () => {
  const edges = [["gw", "web"], ["gw", "inner"]];
  const cluster = asHosted(asGateway(httpCluster({ gw: 8787, web: 8080, inner: 9000 }, edges), "gw"), "inner", "gw");
  const yaml = emitCompose(cluster);
  assert.deepEqual(commandOf(yaml, "gw"), [...GATEWAY_ARGS, "--external-addr=cloister.WEB_URL=web:8080"]);
  assert.doesNotMatch(yaml, /INNER_URL|^  inner:/m);
  assert.deepEqual(networksOf(yaml, "gw"), ["inside.gw.web"]);
  // The file is the one compose writes for the cluster without the Worker
  // and its connection: nothing of an edge inside a host is a placement's.
  const without = asGateway(httpCluster({ gw: 8787, web: 8080 }, [["gw", "web"]]), "gw");
  assert.equal(yaml.replace(/^# .*\n/gm, ""), emitCompose(without).replace(/^# .*\n/gm, ""));
});

// The reading ADR-0089 retires: a bundle with an image of its own was taken
// to be inside the gateway's workerd because it named a Worker, so it was
// given no address and no network while compose still ran its container.
test("emitCompose: a peer that names a Worker and runs its own image is another workerd, reached at an address", () => {
  const cluster = asGateway(httpCluster({ gw: 8787, web: 8080, inner: 9000 }, [["gw", "web"], ["gw", "inner"]]), "gw");
  cluster.bundles.find((b) => b.name === "inner").workerdServiceName = "inner";
  const yaml = emitCompose(cluster);
  assert.deepEqual(commandOf(yaml, "gw"), [...GATEWAY_ARGS, "--external-addr=cloister.WEB_URL=web:8080", "--external-addr=cloister.INNER_URL=inner:9000"]);
  assert.deepEqual(networksOf(yaml, "gw"), ["inside.gw.inner", "inside.gw.web"]);
});

test("emitCompose: an edge inside a host is compose's to say nothing about when the host is placed elsewhere", () => {
  // The host runs as a microVM in the compose env, with the Worker inside it.
  const cluster = asHosted(asGateway(httpCluster({ gw: 8787, web: 8080, inner: 9000 }, [["gw", "inner"]]), "gw"), "inner", "gw");
  for (const b of cluster.bundles) b.placements = b.name === "gw" ? [{ env: "compose", kind: "microvm" }] : b.name === "web" ? [{ env: "compose", kind: "compose" }] : [];
  const yaml = emitCompose(cluster);
  assert.doesNotMatch(yaml, /^  gw:|^  inner:|INNER_URL/m);
  assert.match(yaml, /^  web:/m);
});

test("emitCompose: a gateway with connections and no command is refused: compose's command replaces the image's", () => {
  assert.throws(
    () => emitCompose(asGateway(httpCluster({ gw: 8787, web: 8080 }, [["gw", "web"]]), "gw", [])),
    /bundle "gw" runs workerd, and binding "cloister\.WEB_URL" leaves it, so every placement gives the address on workerd's command line, after the bundle's args\. A placement's arguments replace the image's command, so declare that command in args/,
  );
  // With no connection there is nothing to give, and the image's own command runs.
  assert.deepEqual(commandOf(emitCompose(asGateway(httpCluster({ gw: 8787 }, []), "gw", [])), "gw"), []);
});

test("emitCompose: each gateway declares its image's command, in every cluster this repository ships", async () => {
  // compose writes the gateway's command, so the command a cluster declares
  // is the one its gateway runs. It must be the image's own (apko.yaml), or
  // the address flags follow a command the image does not run.
  const { parse } = await import("yaml");
  const cmd = parse(readFileSync(resolve(ROOT, "apko.yaml"), "utf8")).cmd;
  assert.equal(typeof cmd, "string");
  const files = ["cluster.toml", ...readdirSync(resolve(ROOT, "recipes")).map((r) => `recipes/${r}/cluster.toml`).filter((f) => existsSync(resolve(ROOT, f)))];
  let gateways = 0;
  for (const file of files) {
    const cluster = await parseTomlToCluster(readFileSync(resolve(ROOT, file), "utf8"));
    for (const b of cluster.bundles.filter((x) => x.workerdServiceName)) {
      gateways++;
      assert.equal(b.kind.external.args.join(" "), cmd, `${file}: bundle "${b.name}" runs "${b.kind.external.args.join(" ")}", and the image's command is "${cmd}"`);
    }
  }
  assert.ok(gateways >= 5, `found ${gateways} gateways across ${files.join(", ")}`);
});

// ── emitCompose: compose is a placement (ADR-0070 §2 amendment) ──────────

const placed = (cluster, name, rows, executionMode) => {
  const b = cluster.bundles.find((x) => x.name === name);
  b.placements = rows.map(([env, kind]) => ({ env, kind, manifest: "", ports: [], name: "" }));
  if (executionMode) b.kind = { external: { ...b.kind.external, executionMode } };
  return cluster;
};

test("emitCompose: only bundles placed compose for the compose env are run, and the file names each other one and why", () => {
  const cluster = httpCluster({ a: 0, vm: 0, k8s: 0, elsewhere: 0, both: 0 }, []);
  placed(cluster, "vm", [], "microvm");                                   // implicitly microvm
  placed(cluster, "k8s", [["compose", "kubernetes"]]);
  placed(cluster, "elsewhere", [["prod", "kubernetes"]]);
  placed(cluster, "both", [["local", "microvm"], ["compose", "compose"]], "microvm");
  const yaml = emitCompose(cluster);
  assert.match(yaml, /^# Runs the bundles placed "compose" for env "compose"\.$/m);
  assert.match(yaml, /^  a:$/m, "an external bundle with no rows that is not a microvm is placed compose");
  assert.match(yaml, /^  both:$/m, "a bundle may be a microvm in one env and a compose service in another");
  for (const name of ["vm", "k8s", "elsewhere"]) assert.doesNotMatch(yaml, new RegExp(`^  ${name}:$`, "m"), `${name} is not a service`);
  assert.match(yaml, /^# Not run: vm — it is placed "microvm" for env "compose" \(implicitly, from its executionMode\)\.$/m);
  assert.match(yaml, /^# Not run: k8s — it is placed "kubernetes" for env "compose"\.$/m);
  assert.match(yaml, /^# Not run: elsewhere — it has placements, and none is for env "compose"\.$/m);
  assert.doesNotMatch(yaml, /inside\.(vm|k8s|elsewhere)/, "a bundle that is not run is on no network");
});

test("emitCompose: a microVM bundle is no compose service in a cluster that declares no placement either (ADR-0070 §2)", () => {
  const cluster = httpCluster({ a: 0, vm: 0 }, []);
  placed(cluster, "vm", [], "microvm");
  const yaml = emitCompose(cluster);
  assert.match(yaml, /^  a:$/m);
  assert.doesNotMatch(yaml, /^  vm:$/m);
  assert.match(yaml, /^# Not run: vm — it is placed "microvm" for env "compose" \(implicitly, from its executionMode\)\.$/m);
});

test("emitCompose: a connection to a bundle compose does not run is refused, naming why it is not run", () => {
  const cluster = httpCluster({ a: 0, vm: 8080 }, [["a", "vm"]]);
  placed(cluster, "vm", [["local", "microvm"]], "microvm");
  assert.throws(() => emitCompose(cluster), /connection "vm-url" \(a → vm\) for env "compose" has an end compose does not run: "vm" is not a service here because it has placements, and none is for env "compose"\. Add `\[\[bundles\.placements\]\] env = "compose", kind = "compose"` to "vm"$/);
});

// ── emitCompose: a connection between two compose bundles (ADR-0075 §7) ──

function connectionCluster({ protocol = "art.http", env = [], minStrength = "", targetEnv = "compose", extra = {} } = {}) {
  const c = httpCluster({ api: 0, db: 0, other: 0, ...extra }, []);
  withPorts(c, "db", [["main", 5000, "cluster"]]);
  c.bundles.find((b) => b.name === "db").ports[0].appProtocol = protocol;
  c.bundles.find((b) => b.name === "api").kind.external.env = env;
  c.connections = [{ from: "api", name: "store", appProtocol: protocol, minStrength, targets: [{ env: targetEnv, bundle: "db", port: "main" }] }];
  return c;
}
const bound = (name, extra = {}) => ({ name, value: "", connection: "store", path: "", secret: "", secretKey: "", ...extra });

test("emitCompose: a connection is a network of its two ends, and its env row is the address", () => {
  const yaml = emitCompose(connectionCluster({ env: [bound("STORE_URL"), bound("STORE_API", { path: "/v1" })] }));
  assert.deepEqual(networksOf(yaml, "api"), ["inside.api.db"]);
  assert.deepEqual(networksOf(yaml, "db"), ["inside.api.db"]);
  assert.deepEqual(networksOf(yaml, "other"), ["inside.other"]);
  assert.match(serviceBlock(yaml, "api"), /"STORE_URL=http:\/\/db:5000"/);
  assert.match(serviceBlock(yaml, "api"), /"STORE_API=http:\/\/db:5000\/v1"/);
  assert.doesNotMatch(serviceBlock(yaml, "db"), /    ports:/, "a `cluster` port is reached over the connection and is not on the host");
});

test("emitCompose: a connection with no env row still gets its network", () => {
  assert.deepEqual(networksOf(emitCompose(connectionCluster()), "db"), ["inside.api.db"]);
});

test("emitCompose: a connection in a protocol with no URL form refuses an address row, for a cluster no parser checked, and says where it is dialled", () => {
  assert.throws(() => emitCompose(connectionCluster({ protocol: "art.mysql", env: [bound("DB")] })), new Error(
    'bundle "api" in env "compose": env "DB" is bound to connection "store", which is dialled at db:5000 there in a protocol with no URL form for a variable to hold (ADR-0078 §5)',
  ));
  assert.deepEqual(networksOf(emitCompose(connectionCluster({ protocol: "art.mysql" })), "db"), ["inside.api.db"], "without the row, the network is still there");
});

test("emitCompose: a bundle other than the gateway's host that reads a secret is refused, not written empty", () => {
  const refused = /^Error: emit-compose: bundle "api" env "TOKEN" takes its value from secret "API_TOKEN"\. Under compose a secret reaches only the gateway's host, whose configuration holds the platform's own keys \(ADR-0090 §5\)\. Any other bundle holds no credential: the vault injects one on its way out \(ADR-0081 §2, ADR-0082\)\. A value that is not a credential is a literal$/;
  const token = { name: "TOKEN", value: "", connection: "", path: "", secret: "API_TOKEN", secretKey: "" };
  assert.throws(() => emitCompose(connectionCluster({ env: [token] })), refused);
  // A placement that names the variable does not make it the gateway's.
  const c = connectionCluster({ env: [token] });
  c.bundles.find((b) => b.name === "api").placements = [{ env: "compose", kind: "compose", manifest: "", ports: [], name: "", secrets: [{ variable: "TOKEN", secret: "API_TOKEN_V", secretKey: "" }] }];
  assert.throws(() => emitCompose(c), /^Error: emit-compose: bundle "api" env "TOKEN" takes its value from secret "API_TOKEN"\. Under compose a secret reaches only the gateway's host/);
});

test("emitCompose: a connection with an end compose does not run is refused by name", () => {
  const c = connectionCluster();
  placed(c, "db", [["compose", "kubernetes"]]);
  assert.throws(() => emitCompose(c), /connection "store" \(api → db\) for env "compose" has an end compose does not run: "db" is not a service here because it is placed "kubernetes" for env "compose"\. Add `\[\[bundles\.placements\]\] env = "compose", kind = "compose"` to "db", or remove the connection's target in env "compose": an edge across two placements needs a broker that nothing lowers yet$/);
});

/** `api` reaches a number, a unix socket and one tenant's instance, each by a connection whose address it reads. */
const REACHES_EACH = (() => {
  const bundle = (name, fields, external = "") => `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"
${fields}

[bundles.external]
image = "${name}:1"
${external}
`;
  const port = (at, appProtocol = "art.http") => `ports = [{ name = "main", ${at}, appProtocol = "${appProtocol}", expose = "cluster" }]`;
  const connection = (name, to, appProtocol = "art.http") => `
[[connections]]
from = "api"
name = "${name}"
appProtocol = "${appProtocol}"
targets = [{ env = "compose", bundle = "${to}", port = "main" }]
`;
  return `
[metadata]
name = "one-environment"
version = "0.0.1"
${bundle("api", "", 'env = [{ name = "DB", connection = "db" }, { name = "SOCK", connection = "sock" }, { name = "ALICE", connection = "alice" }]')}
${bundle("db", port("port = 5000"))}
${bundle("sock", port('socket = "/run/t/sock/s.sock"', "x-cloister-rpc"))}
${bundle("store", `perTenant = true\n${port("port = 8080")}`)}
${connection("db", "db")}${connection("sock", "sock", "x-cloister-rpc")}${connection("alice", "store")}
[[routes]]
kind = "tenantDispatch"
path = "/"
tenantDispatch = { tenants = [{ name = "alice", mode = "sni", matchValue = "alice.example", binding = "ALICE" }] }
`;
})();

test("emitCompose: a connection is carried to its target for env compose, whatever it and its ends are given for another env first", async () => {
  const written = async (toml) => readCompose(emitCompose(await parseTomlToCluster(toml)));
  const alone = await written(REACHES_EACH);
  assert.deepEqual(alone.services.api.environment, ["DB=http://db:5000", "SOCK=/run/t/sock/s.sock", "ALICE=http://store-alice:8080"]);
  // In env "local" each connection reaches `away`, which compose does not run, and `db` is dialled on another number.
  const both = editToml(REACHES_EACH, (doc) => {
    const local = { env: "local", kind: "kubernetes" };
    const compose = { env: "compose", kind: "compose" };
    bundleIn(doc, "api").placements = [local, compose];
    bundleIn(doc, "db").placements = [{ ...local, ports: [{ name: "main", port: 80 }] }, compose];
    const ports = doc.connections.map(({ name, appProtocol }, i) => ({ name, port: 9001 + i, appProtocol, expose: "cluster" }));
    doc.bundles.push({ name: "away", kind: "external", tier: "cluster", external: { image: "away:1" }, ports, placements: [local] });
    for (const c of doc.connections) c.targets.unshift({ env: "local", bundle: "away", port: c.name });
  });
  assert.deepEqual(await written(both), alone);
});

test("emitCompose: a connection's network is its two ends' alone, which is as strong as minStrength asks", () => {
  assert.deepEqual(networksOf(emitCompose(connectionCluster({ minStrength: "capability" })), "db"), ["inside.api.db"]);
});

// ── emitCompose: each bundle has a network namespace of its own (ADR-0075 §16, ADR-0091) ──

test("emitCompose: no bundle joins a namespace by its name, with placement rows or none (ADR-0075 §16)", () => {
  for (const rows of [false, true]) {
    const cluster = httpCluster({ "cloister-router": 8787, mache: 7532, other: 0 }, [["cloister-router", "mache"]]);
    if (rows) placed(cluster, "other", [["compose", "compose"]]);
    const yaml = emitCompose(cluster);
    assert.doesNotMatch(serviceBlock(yaml, "mache"), /network_mode/, `rows: ${rows}`);
    assert.deepEqual(networksOf(yaml, "mache"), ["inside.cloister-router.mache"]);
    assert.match(serviceBlock(yaml, "cloister-router"), /"MACHE_URL=http:\/\/mache:7532"/);
  }
});

/** A cluster.toml with a gateway and mache, the one connection between them, and `rows` after mache's [bundles.external]. */
const namedClusterToml = (rows = "", gateway = "cloister-router") => `
[metadata]
name = "t"
version = "0.0.1"

[[bundles]]
name = "${gateway}"
kind = "external"
tier = "cluster"

[bundles.external]
image = "x/gw"

[[bundles.external.env]]
name = "MACHE_URL"
connection = "code"

[[bundles]]
name = "mache"
kind = "external"
tier = "cluster"

[bundles.external]
image = "x/mache"
${rows}
[[bundles.ports]]
name = "mcp"
port = 7532
appProtocol = "art.http"
expose = "cluster"

[[connections]]
from = "${gateway}"
name = "code"
appProtocol = "art.http"

[[connections.targets]]
env = "compose"
bundle = "mache"
port = "mcp"
`;

test("a cluster the retired name rule applied to is refused when it is parsed, and saying where mache listens, or where it runs, ends that (ADR-0075 §16)", async () => {
  // No placement row anywhere, and bundles named mache and cloister-router:
  // the condition under which mache used to join the gateway by its name.
  await assert.rejects(
    parseTomlToCluster(namedClusterToml()),
    new Error(
      `bundle "mache" ran inside "cloister-router"'s network namespace because of its name, in a cluster where no bundle ` +
        `declares a placement row. Each bundle has a namespace of its own now (ADR-0075 §16, ADR-0091). Where mache serves on ` +
        `loopback alone, say so: loopbackOnly = true on its [[bundles.ports]] row, and \${CLOISTER_ADDR_<port>} in the args that ` +
        `tell it where to listen. Where it listens on every address, say where it runs: \`[[bundles.placements]] env = "compose", ` +
        `kind = "compose"\``,
    ),
  );
  // Either answer is accepted, and the emitter does what it says.
  const said = editToml(namedClusterToml(), (doc) => {
    bundleIn(doc, "mache").external.args = ["--http", "${CLOISTER_ADDR_mcp}"];
    bundleIn(doc, "mache").ports[0].loopbackOnly = true;
    bundleIn(doc, "cloister-router").workerdServiceName = "cloister";
    Object.assign(bundleIn(doc, "cloister-router").external, { args: GATEWAY_ARGS, state: "gateway" });
  });
  const { services } = readCompose(emitCompose(await parseTomlToCluster(said)));
  assert.deepEqual([services.mache.network_mode, services.mache.command], ["service:mache.mcp", ["--http", "127.0.0.1:7533"]]);
  const placed = '\n[[bundles.placements]]\nenv = "compose"\nkind = "compose"\n';
  assert.deepEqual(networksOf(emitCompose(await parseTomlToCluster(namedClusterToml(placed))), "mache"), ["inside.cloister-router.mache"]);
  // The rule needed both names, so a cluster without one was never under it.
  assert.deepEqual(networksOf(emitCompose(await parseTomlToCluster(namedClusterToml("", "gateway"))), "mache"), ["inside.gateway.mache"]);
});

// ── Values reach compose as written ──────────────────────────────────────
//
// Compose interpolates every value in a file it loads: `$NAME` and `${NAME}`
// are taken from the environment `compose` runs in, and `$$` is one `$`. A
// value a bundle declares is what its process is given, under compose as
// under every placement, so the emitter escapes what compose would read as a
// variable (compose-file.mjs). `task smoke:compose-hold` starts a cluster
// with such values and reads them back from the running containers.

const AS_WRITTEN = ["$HOME", "${HOME}", "${HOME:-x}", "$$", "$(id)", "\"q\" # not a comment", "on", "0755", "a\nb"];

test("emitCompose: a bundle's description, entryPoint, args and literal env values reach compose as written", () => {
  const cluster = baseCluster();
  cluster.metadata.version = "1\nservices:\n  evil: {}";
  cluster.bundles.push({
    name: "app",
    description: `costs $5, reads $HOME and \${X}, says "hi"`,
    tier: "cluster",
    holdsCredential: [],
    workerdServiceName: "",
    hypervisorRationale: "",
    kind: {
      external: {
        image: "app:1",
        entryPoint: "/bin/sh $0",
        args: AS_WRITTEN,
        env: AS_WRITTEN.map((value, i) => ({ name: `V${i}`, value, connection: "", path: "", secret: "", secretKey: "" })),
      },
    },
  });
  const yaml = emitCompose(cluster);
  for (const env of [{}, { HOME: "/root", X: "1" }]) {
    for (const version of ["1.1", "1.2"]) {
      const read = readCompose(yaml, { env, version });
      assert.deepEqual(Object.keys(read.services).sort(), ["app", "cloister-router"], "the version's newline added no service");
      const app = read.services.app;
      assert.deepEqual(app.entrypoint, ["/bin/sh $0"]);
      assert.deepEqual(app.command, AS_WRITTEN);
      assert.deepEqual(app.environment, AS_WRITTEN.map((value, i) => `V${i}=${value}`));
      assert.ok(app.labels.includes(`cloister.description=app:1 — costs $5, reads $HOME and \${X}, says "hi"`), app.labels.join("\n"));
    }
  }
});

test("emitCompose: a tenant's match value reaches compose as written, in its label and its environment", () => {
  const matchValue = `/t/"bob"$HOME\${X}`;
  const yaml = emitCompose(perTenantCluster([{ name: "bob", mode: "path-prefix", matchValue, binding: "T_APP" }]));
  const bob = readCompose(yaml, { env: { HOME: "/root", X: "1" } }).services["tenant-app-bob"];
  assert.ok(bob.labels.includes(`cloister.dispatch-match=${matchValue}`), bob.labels.join("\n"));
  assert.ok(bob.environment.includes(`TENANT_MATCH_VALUE=${matchValue}`), bob.environment.join("\n"));
});
