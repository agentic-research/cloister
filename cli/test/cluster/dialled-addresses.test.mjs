// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a bundle dials one of its connections is given by its placement, and
// its args and its env rows' values may name it inside a text (ADR-0078 §5):
// `${CLOISTER_CONNECTION_URL_<connection>}`, what a variable bound to the
// connection holds, `${CLOISTER_CONNECTION_ADDR_<connection>}`, its host and
// port, or `${CLOISTER_CONNECTION_HOST_<connection>}` and
// `${CLOISTER_CONNECTION_PORT_<connection>}`, one of the two. Every placement
// writes them, and a row bound to a connection, through one function
// (`rowValue`), and cluster.toml is refused where it names what no placement
// can give. Where a bundle's own ports listen is held in
// listen-addresses.test.mjs, and how `inspect` reads such a text in
// bundle-start.test.mjs, and in values.test.mjs and service-targets.test.mjs of
// cli/test/facts/.
//
// Run with:
//   node --test cli/test/cluster/dialled-addresses.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";
import { stringify } from "smol-toml";

import { buildLaunchPlan } from "../../commands/runtime-plan.mjs";
import { readCompose } from "../../lib/cluster/compose-file.mjs";
import { addressTokens, checkableBundle, connectionsNamedIn, listenAddresses, rowValue, secretBorne, startOf } from "../../lib/cluster/connections.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { knativeWorkload, kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { bundle, declared, lowered, to } from "../fixtures/kubernetes-cluster.mjs";
import { headerOf, objectsIn } from "../fixtures/parsed.mjs";
import { tableAdmits } from "../fixtures/platform-admits-table.mjs";

/** The token that gives `form` of where connection `name` is dialled. */
const token = (form, name) => `\${CLOISTER_CONNECTION_${form}_${name}}`;

/** Each environment of the cluster below, by the placement its bundles have there. */
const PLACED = Object.freeze({ compose: "compose", kubernetes: "kind", knative: "run", microvm: "vm" });
const LOCK = {
  images: ["web", "api", "db"].map((name) => ({
    ref: `example.com/${name}:1`, digest: `sha256:${"a".repeat(64)}`,
    rootfs: [{ platform: "linux/arm64", digest: `blake3-256:${"b".repeat(64)}`, image: `sha256:${"a".repeat(64)}` }],
  })),
};

/**
 * A cluster in which `web` dials `api`, over HTTP, and `db`, in a protocol with
 * no URL form, and is started with `args` and `env`, in every placement at once.
 * On Knative `web` and `api` are Knative Services, which a peer dials on 80, and
 * `db` a Deployment.
 */
function shop({ args = [], env = [] } = {}) {
  const rows = (name) => Object.entries(PLACED).map(([kind, at]) => {
    const placed = kind === "knative" && name === "db" ? "kubernetes" : kind;
    return {
      env: at, kind: placed,
      ...(["kubernetes", "knative"].includes(placed) ? { manifest: `${name}-${at}.yaml` } : {}),
      ...(placed === "knative" ? { ports: [{ name: "main", port: 80 }] } : {}),
    };
  });
  const one = (name, port, appProtocol, external = {}) => ({
    name, kind: "external", tier: "cluster", external: { image: `example.com/${name}:1`, entryPoint: `/${name}`, executionMode: "microvm", ...external },
    ports: [{ name: "main", port, appProtocol, expose: "cluster" }], placements: rows(name),
  });
  const connection = (name, appProtocol) => ({ from: "web", name, appProtocol, targets: Object.values(PLACED).map((at) => ({ env: at, bundle: name, port: "main" })) });
  return {
    metadata: { name: "shop", version: "0.0.1" },
    bundles: [one("web", 9000, "art.http", { args, env }), one("api", 8080, "art.http"), one("db", 3306, "art.mysql")],
    connections: [connection("api", "art.http"), connection("db", "art.mysql")],
  };
}
const parsed = (cluster) => parseTomlToCluster(stringify(cluster));

/** What each placement starts `web` with: its arguments, and its variables by name. */
const STARTS = Object.freeze({
  compose: (cluster) => {
    const { command, environment } = readCompose(emitCompose(cluster)).services.web;
    return { args: command, env: Object.fromEntries(environment.map((row) => [row.slice(0, row.indexOf("=")), row.slice(row.indexOf("=") + 1)])) };
  },
  kubernetes: (cluster) => inPod(cluster, kubernetesWorkload, "kind"),
  knative: (cluster) => inPod(cluster, knativeWorkload, "run"),
  microvm: (cluster) => {
    const plan = buildLaunchPlan(cluster, LOCK, {
      bundle: "web", env: "vm", workspace: "/w", controlSocket: "/tmp/web.sock", channelDir: "/tmp/ch",
      rootfsInCas: () => ({ present: true, casRoot: "/cas" }), guestPlatform: () => "linux/arm64",
      platformAdmits: tableAdmits({ "linux/arm64": { admitted: ["linux/arm64"], overlapping: ["linux/arm64"] } }),
    });
    return { args: plan.artifact.args, env: Object.fromEntries(plan.environment.map(({ name, value }) => [name, value])) };
  },
});
const manifestOf = (cluster, workload, env) =>
  workload(cluster.bundles[0], { bundles: cluster.bundles.map(checkableBundle), connections: cluster.connections, env, declared: cluster });
function inPod(cluster, workload, env) {
  const [container] = objectsIn(manifestOf(cluster, workload, env)).flatMap(({ spec }) => spec.template?.spec.containers ?? []);
  return { args: container.args, env: Object.fromEntries(container.env.map(({ name, value }) => [name, value])) };
}

/** Where `api` and `db` are dialled in each placement, as host and port, and the URL of the first. */
const DIALLED = Object.freeze({
  compose: { api: ["api", 8080], db: ["db", 3306], url: "http://api:8080" },
  kubernetes: { api: ["api.api.svc.cluster.local", 8080], db: ["db.db.svc.cluster.local", 3306], url: "http://api.api.svc.cluster.local:8080" },
  // Knative serves a bundle on 80, which http:// implies.
  knative: { api: ["api.api.svc.cluster.local", 80], db: ["db.db.svc.cluster.local", 3306], url: "http://api.api.svc.cluster.local" },
  // The guest's loopback, where the runner presents each grant (confinement/v1 §6).
  microvm: { api: ["127.0.0.1", 8080], db: ["127.0.0.1", 3306], url: "http://127.0.0.1:8080" },
});

// ── What each placement writes ──────────────────────────────────────────────

test("each placement writes where a connection is dialled there, as a URL, a host and port, or one of the two, in an argument and in a value, and the text around it as written", async () => {
  const cluster = await parsed(shop({
    args: ["--api", token("URL", "api"), `--peers=${token("ADDR", "api")},${token("ADDR", "db")}`, "--quiet"],
    env: [
      { name: "DB_HOST", value: token("HOST", "db") },
      { name: "DB_PORT", value: token("PORT", "db") },
      { name: "DB_DSN", value: `app@tcp(${token("ADDR", "db")})/shop?parseTime=true` },
      { name: "SELF", value: `http://${"${CLOISTER_ADDR_main}"}/ and ${token("URL", "api")}/` },
    ],
  }));
  assert.deepEqual(Object.keys(STARTS), Object.keys(DIALLED));
  for (const [kind, { api, db, url }] of Object.entries(DIALLED)) {
    const own = kind === "microvm" ? "127.0.0.1:9000" : "0.0.0.0:9000";
    assert.deepEqual(STARTS[kind](cluster), {
      args: ["--api", url, `--peers=${api.join(":")},${db.join(":")}`, "--quiet"],
      env: { DB_HOST: db[0], DB_PORT: String(db[1]), DB_DSN: `app@tcp(${db.join(":")})/shop?parseTime=true`, SELF: `http://${own}/ and ${url}/` },
    }, kind);
  }
});

test("a value that is a connection's URL and a path is what a variable bound to the connection holds, in every placement", async () => {
  const cluster = await parsed(shop({ env: [{ name: "BOUND", connection: "api", path: "/v1" }, { name: "NAMED", value: `${token("URL", "api")}/v1` }] }));
  for (const [kind, start] of Object.entries(STARTS)) {
    const { env } = start(cluster);
    assert.equal(env.BOUND, `${DIALLED[kind].url}/v1`, kind);
    assert.equal(env.NAMED, env.BOUND, kind);
  }
});

test("a `$` beside such an address reaches the process as written, whatever the placement expands in a value", async () => {
  const text = `$HOME \${PATH} $(DB_HOST) $$ ${token("HOST", "db")}`;
  const cluster = await parsed(shop({ args: [text], env: [{ name: "DB_HOST", value: token("HOST", "db") }, { name: "NOTE", value: text }] }));
  for (const kind of ["compose", "microvm"]) {
    const written = `$HOME \${PATH} $(DB_HOST) $$ ${DIALLED[kind].db[0]}`;
    const { args, env } = STARTS[kind](cluster);
    assert.deepEqual([args[0], env.NOTE], [written, written], kind);
  }
  // kubelet reads each $$ as one $ (kubelet-values.mjs).
  for (const kind of ["kubernetes", "knative"]) {
    const written = `$$HOME $\${PATH} $$(DB_HOST) $$$$ ${DIALLED[kind].db[0]}`;
    const { args, env } = STARTS[kind](cluster);
    assert.deepEqual([args[0], env.NOTE], [written, written], kind);
  }
});

test("a bundle that runs once per tenant is dialled, in a text too, at the instance that the caller's env row names (ADR-0075 §12)", async () => {
  const toml = shop({ env: [{ name: "ACME", connection: "api" }, { name: "ACME_HOST", value: token("HOST", "api") }] });
  for (const b of toml.bundles) b.placements = b.placements.filter(({ env }) => env === "compose");
  for (const c of toml.connections) c.targets = c.targets.filter(({ env }) => env === "compose");
  toml.bundles[1].perTenant = true;
  toml.routes = [{ kind: "tenantDispatch", path: "/", tenantDispatch: { tenants: [{ name: "acme", mode: "sni", matchValue: "acme.example", binding: "ACME" }] } }];
  assert.deepEqual(STARTS.compose(await parsed(toml)).env, { ACME: "http://api-acme:8080", ACME_HOST: "api-acme" });
});

test("a Service cloister does not place is dialled at its cluster DNS name and its port", async () => {
  const toml = shop({ args: [token("ADDR", "cache"), token("HOST", "cache"), token("PORT", "cache")] });
  toml.connections.push({ from: "web", name: "cache", appProtocol: "x-myorg-cache", targets: [{ env: "kind", kubernetesService: { name: "cache", namespace: "platform", port: 6379 } }] });
  const [container] = objectsIn(manifestOf(await parsed(toml), kubernetesWorkload, "kind")).flatMap(({ spec }) => spec.template?.spec.containers ?? []);
  assert.deepEqual(container.args, ["cache.platform.svc.cluster.local:6379", "cache.platform.svc.cluster.local", "6379"]);
});

test("a lowered manifest's header says which argument and variable was given an address for this placement, and what a Secret that holds such a text needs", async () => {
  const toml = shop({
    args: ["--api", token("URL", "api"), `${token("ADDR", "api")},${token("ADDR", "db")}`],
    env: [{ name: "DB_DSN", value: `app@tcp(${token("ADDR", "db")})/shop` }, { name: "LOG", value: "debug" }],
  });
  const header = headerOf(manifestOf(await parsed(toml), kubernetesWorkload, "kind")).map((line) => line.trim());
  const at = header.indexOf("Written for this placement:");
  assert.deepEqual(header.slice(at + 1, at + 4), [
    '- args[1]: the address of connection "api", in the text cluster.toml gives',
    '- args[2]: the addresses of connections "api" and "db", in the text cluster.toml gives',
    '- env DB_DSN: the address of connection "db", in the text cluster.toml gives',
  ]);
  // The same row where its placement reads the variable from a Secret: the
  // address goes into it, by hand.
  toml.bundles[0].placements.find((p) => p.env === "kind").secrets = [{ variable: "DB_DSN", secret: "db", secretKey: "dsn" }];
  const cluster = await parsed(toml);
  const theirs = headerOf(manifestOf(cluster, kubernetesWorkload, "kind")).map((line) => line.trim()).join(" ");
  assert.ok(theirs.includes('env DB_DSN: create Secret "db" with key "dsn" in namespace "web". Its value is not in cluster.toml. ' +
    'cluster.toml says its text names the address of connection "db": write the address for this placement into it.'), theirs);
  assert.doesNotMatch(theirs, /env DB_DSN: the address/);
  // So that connection is one the Secret holds there, and nowhere else.
  assert.deepEqual([...secretBorne(cluster.bundles, "kind")], [["web\u0000db", { secret: "db", env: "DB_DSN" }]]);
  assert.deepEqual([...secretBorne(cluster.bundles, "compose")], []);
});

test("`cluster k8s` finds each declared connection in what `cluster lower` writes where a text names its host, its host and port, or its URL", async () => {
  for (const [form, evidence] of [["HOST", "api.api.svc.cluster.local"], ["ADDR", "api.api.svc.cluster.local:8080"], ["URL", "http://api.api.svc.cluster.local:8080"]]) {
    for (const external of [{ args: [`--api=${token(form, "api")}`] }, { env: [{ name: "API", value: token(form, "api") }] }]) {
      const written = await declared([bundle("web", "kubernetes", external), bundle("api")], [to("web", "api")]);
      assert.ok(written.manifests.web.includes(evidence), `${form}, ${JSON.stringify(external)}`);
      const { references, unreferenced } = lowered(written);
      assert.deepEqual(references.map((r) => [r.bundle, r.to, r.connections]), [["web", "api", ["api"]]], form);
      assert.deepEqual(unreferenced, [], form);
    }
  }
});

// ── Reading a token ─────────────────────────────────────────────────────────

test("a token that names a connection is ${CLOISTER_CONNECTION_<form>_<connection>}, whose name is any text up to its brace, and is told from one that names a port of that name", () => {
  const read = (written) => addressTokens(written).tokens.map(({ at, end, ...rest }) => [written.slice(at, end), rest]);
  for (const form of ["URL", "ADDR", "HOST", "PORT"]) {
    assert.deepEqual(read(`a ${token(form, "db")} b`), [[token(form, "db"), { form, connection: "db" }]], form);
  }
  assert.deepEqual(read(`${"${CLOISTER_ADDR_http}"}${token("ADDR", "http")}`), [["${CLOISTER_ADDR_http}", { form: "ADDR", port: "http" }], [token("ADDR", "http"), { form: "ADDR", connection: "http" }]]);
  // A connection's name is only its declarer's to choose, so a token holds any.
  assert.deepEqual(read(token("HOST", "Orders DB_2")), [[token("HOST", "Orders DB_2"), { form: "HOST", connection: "Orders DB_2" }]]);
  for (const written of ["${CLOISTER_CONNECTION_db}", "${CLOISTER_CONNECTION_IP_db}", "${CLOISTER_CONNECTION_ADDR_}", "${CLOISTER_CONNECTION_ADDR_db", "${CLOISTER_CONNECTION_ADDR_${x}}", "${CLOISTER_URL_db}"]) {
    assert.deepEqual(addressTokens(`-${written}`), { tokens: [], problem: 1 }, written);
  }
  assert.deepEqual(connectionsNamedIn(`${token("HOST", "db")}:${token("PORT", "db")},${"${CLOISTER_ADDR_http}"},${token("URL", "api")}`), ["db", "api"]);
  assert.deepEqual(connectionsNamedIn("$HOME"), []);
});

test("a start or a value that names a connection is refused where no placement says where it is dialled", async () => {
  const { bundles: [web] } = await parsed(shop({ args: [token("URL", "api")], env: [{ name: "API", connection: "api" }] }));
  const ungiven = (what) => new Error(`${what} names the address of connection "api", which its placement gives, and no placement's addresses were given (ADR-0078 §5)`);
  for (const addresses of [undefined, listenAddresses(web, "compose")]) {
    assert.throws(() => startOf(web.kind.external, addresses), ungiven("args[0]"));
    assert.throws(() => rowValue(web.kind.external.env[0], addresses), ungiven('env "API"'));
  }
});

// ── What cluster.toml refuses ───────────────────────────────────────────────

test("a text that names a connection no placement could give the address of is refused when cluster.toml is read, in an argument and in a value", async () => {
  const socket = (toml) => {
    toml.bundles[2].ports = [{ name: "main", socket: "/run/t/db/s.sock", appProtocol: "x-myorg-rpc", expose: "cluster" }];
    toml.bundles[2].placements = [{ env: "compose", kind: "compose" }];
    toml.connections[1] = { ...toml.connections[1], appProtocol: "x-myorg-rpc", targets: [{ env: "compose", bundle: "db", port: "main" }] };
  };
  const cases = [
    [token("ADDR", "cache"), () => {}, 'names ${CLOISTER_CONNECTION_ADDR_cache}, but bundle "web" declares no connection "cache" (it declares: api, db). Declare it in [[connections]] (ADR-0078 §5)'],
    // The connection of that name is another bundle's.
    [token("ADDR", "cache"), (toml) => { toml.connections.push({ ...toml.connections[1], from: "api", name: "cache" }); }, 'names ${CLOISTER_CONNECTION_ADDR_cache}, but bundle "web" declares no connection "cache" (it declares: api, db). Declare it in [[connections]] (ADR-0078 §5)'],
    [token("ADDR", "api"), (toml) => { toml.connections = []; }, 'names ${CLOISTER_CONNECTION_ADDR_api}, but bundle "web" declares no connection "api" (it declares none). Declare it in [[connections]] (ADR-0078 §5)'],
    [token("HOST", "db"), socket, 'names ${CLOISTER_CONNECTION_HOST_db}, but connection "db" reaches the unix socket "db.main" in env "compose", which has no host or number. ' +
      "An env row with `connection` holds the socket's path (ADR-0078 §5)"],
    [token("URL", "db"), () => {}, 'names ${CLOISTER_CONNECTION_URL_db}, but connection "db" speaks "art.mysql", which has no URL form. Write the text its program takes, with ' +
      "${CLOISTER_CONNECTION_ADDR_db} where its host and port stand (ADR-0078 §5)"],
    ["${CLOISTER_CONNECTION_IP_db}", () => {}, 'holds "${CLOISTER_" at character 5 where no address token begins. It begins ${CLOISTER_ADDR_<port>}, ${CLOISTER_HOST_<port>} or ${CLOISTER_PORT_<port>}, ' +
      "<port> being the name of one of the bundle's TCP ports, or ${CLOISTER_CONNECTION_URL_<connection>}, ${CLOISTER_CONNECTION_ADDR_<connection>}, ${CLOISTER_CONNECTION_HOST_<connection>} or " +
      "${CLOISTER_CONNECTION_PORT_<connection>}, <connection> being the name of one of its connections, and nothing else (ADR-0078 §5)"],
  ];
  for (const [written, edit, message] of cases) {
    for (const [fields, what] of [[{ args: ["-v", `--x= ${written}`] }, "args[1]"], [{ env: [{ name: "X", value: `--x= ${written}` }] }, 'env "X" value']]) {
      const toml = shop(fields);
      edit(toml);
      await assert.rejects(parsed(toml), new Error(`bundle "web" ${what} ${message}`), `${written} in ${what}`);
    }
  }
});

test("a variable bound to a connection whose protocol has no URL form is refused when cluster.toml is read, unless every environment reads it from a secret, and what the refusal says to write is taken", async () => {
  const bound = shop({ env: [{ name: "DB", connection: "db" }] });
  await assert.rejects(parsed(bound), new Error(
    'bundle "web" env "DB" is bound to a connection it cannot hold the address of: connection "db" speaks "art.mysql", which has no URL form. In place of `connection`, write the text its program takes ' +
      "as the row's `value`, with ${CLOISTER_CONNECTION_ADDR_db} where its host and port stand, or ${CLOISTER_CONNECTION_HOST_db} and ${CLOISTER_CONNECTION_PORT_db} (ADR-0078 §5)",
  ));
  const told = await parsed(shop({ env: [{ name: "DB", value: `app@tcp(${token("ADDR", "db")})/` }, { name: "HOST", value: token("HOST", "db") }, { name: "PORT", value: token("PORT", "db") }] }));
  assert.deepEqual(STARTS.compose(told).env, { DB: "app@tcp(db:3306)/", HOST: "db", PORT: "3306" });

  // A secret holds the text its operator wrote, in whatever form.
  for (const row of [{ name: "DB", secret: "db", connection: "db" }, { name: "DB", connection: "db" }]) {
    const toml = shop({ env: [row] });
    const secrets = [{ variable: "DB", secret: "db", secretKey: "dsn" }];
    toml.bundles[0].external.executionMode = "";
    for (const b of toml.bundles) b.placements = b.placements.filter(({ env }) => env === "kind").map((p) => (b.name === "web" && !row.secret ? { ...p, secrets } : p));
    for (const c of toml.connections) c.targets = c.targets.filter(({ env }) => env === "kind");
    await assert.doesNotReject(parsed(toml), JSON.stringify(row));
  }
});

test("a variable bound to a connection that reaches a socket holds its path, though another environment's placement refuses to write a number in a protocol with no URL form", async () => {
  const toml = shop({ env: [{ name: "RPC", connection: "rpc" }] });
  toml.bundles.push({
    name: "rpc", kind: "external", tier: "cluster", external: { image: "example.com/rpc:1" }, placements: [{ env: "compose", kind: "compose" }],
    ports: [{ name: "main", socket: "/run/t/rpc/s.sock", appProtocol: "x-myorg-rpc", expose: "cluster" }],
  });
  toml.connections.push({ from: "web", name: "rpc", appProtocol: "x-myorg-rpc", targets: [{ env: "compose", bundle: "rpc", port: "main" }, { env: "kind", kubernetesService: { name: "rpc", namespace: "platform", port: 7000 } }] });
  const cluster = await parsed(toml);
  assert.deepEqual(STARTS.compose(cluster).env, { RPC: "/run/t/rpc/s.sock" });
  assert.throws(() => STARTS.kubernetes(cluster), new Error(
    'bundle "web" in env "kind": env "RPC" is bound to connection "rpc", which is dialled at rpc.platform.svc.cluster.local:7000 there in a protocol with no URL form for a variable to hold (ADR-0078 §5)',
  ));
});

test("a Worker's connections are bindings, so no text of its bundle names one, and one in a protocol that no binding carries is refused as a binding", async () => {
  const toml = shop({ env: [{ name: "DB", connection: "db" }] });
  Object.assign(toml.bundles[0], { workerdServiceName: "web" });
  await assert.rejects(parsed(toml), new Error(
    'bundle "web" (the Worker "web" in "web"\'s workerd) reads connection "db" as "DB", which speaks "art.mysql". A service binding carries HTTP/1.1 requests ' +
      "(art.http, art.mcp-jsonrpc): workerd's external service speaks nothing else (ADR-0075 §14)",
  ));
  toml.bundles[0].external.env = [{ name: "NOTE", value: token("ADDR", "api") }];
  await assert.rejects(parsed(toml), /bundle "web" env "NOTE" value names \$\{CLOISTER_CONNECTION_ADDR_api\}, but the bundle is the Worker "web", which reaches a connection through its binding: an env row with `connection` \(ADR-0075 §14\)/);
});
