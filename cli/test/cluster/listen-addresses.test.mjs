// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Where a bundle's port listens is given by its placement (ADR-0078 §5). The
// bundle's args name it by the port: `${CLOISTER_ADDR_<port>}` (its host and
// number), `${CLOISTER_HOST_<port>}` or `${CLOISTER_PORT_<port>}`. One
// function gives the addresses (`listenAddresses`): every address, 0.0.0.0,
// where peers reach the port over the placement's network, and loopback where
// nothing outside the process's network namespace may reach it, always at the
// port's own number. Every placement's start takes them (`startOf`), and
// cluster.toml is refused when an argument names what no placement can give.
// What each placement writes is held in start.test.mjs, beside the rest of
// the start.
//
// Run with:
//   node --test cli/test/cluster/listen-addresses.test.mjs

import { test } from "node:test";
import { strict as assert } from "node:assert";

import { parse as parseYaml } from "yaml";

import { lowerEnvironment } from "../../commands/runtime-plan.mjs";
import { readCompose } from "../../lib/cluster/compose-file.mjs";
import { EVERY_ADDRESS, LOOPBACK, addressTokens, checkableBundle, hostAddresses, hostTarget, listenAddresses, rowValue, startOf } from "../../lib/cluster/connections.mjs";
import { emitCompose } from "../../lib/cluster/emit-compose.mjs";
import { knativeWorkload, kubernetesWorkload } from "../../lib/cluster/emit-workload.mjs";
import { parseTomlToCluster } from "../../lib/cluster/toml-to-cluster.mjs";
import { objectsIn } from "../fixtures/parsed.mjs";

const IMAGE = `example.test/web@sha256:${"0".repeat(64)}`;
/** An address token naming `port`, as an argument writes it. */
const token = (form, port) => "${CLOISTER_" + form + "_" + port + "}";

/**
 * A bundle `name` started with `args`, with TCP ports `http` (`numbers[0]`,
 * exposed `expose`) and `admin` (`numbers[1]`, which nothing else reaches),
 * more `ports` rows, `external` fields, and placement `rows`.
 */
function bundle(name, { args = [], expose = "cluster", rows = "", external = "", ports = "", numbers = [8080, 9090] } = {}) {
  return `
[[bundles]]
name = "${name}"
kind = "external"
tier = "cluster"

[bundles.external]
image = "${IMAGE}"
args = ${JSON.stringify(args)}
${external}

[[bundles.ports]]
name = "http"
port = ${numbers[0]}
appProtocol = "art.http"
expose = "${expose}"

[[bundles.ports]]
name = "admin"
port = ${numbers[1]}
appProtocol = "art.http"
expose = "none"
${ports}${rows}`;
}
/** A placement row in `env`, with `more` after it (its ports rows). */
const placed = (env, kind, more = "") => `
[[bundles.placements]]
env = "${env}"
kind = "${kind}"
${kind === "kubernetes" || kind === "knative" ? `manifest = "web-${env}.yaml"` : ""}
${more}`;
const MICROVM = 'executionMode = "microvm"';
/** An env row that sets `name` to `value`. */
const variable = (name, value) => `\n[[bundles.external.env]]\nname = ${JSON.stringify(name)}\nvalue = ${JSON.stringify(value)}\n`;
const SOCKET = '\n[[bundles.ports]]\nname = "ctl"\nsocket = "/run/t/web/s.sock"\nappProtocol = "art.http"\nexpose = "cluster"\n';
const parsed = (...bundles) => parseTomlToCluster(`[metadata]\nname = "shop"\nversion = "0.1.0"\n${bundles.join("")}`);
const named = (c, name) => c.bundles.find((b) => b.name === name);
/** Each TCP port's address in `env`, as "host:number", or null where the bundle is not placed. */
function addressesIn(c, name, env) {
  const { ports } = listenAddresses(named(c, name), env);
  return ports === null ? null : Object.fromEntries([...ports].map(([port, a]) => [port, `${a.host}:${a.number}`]));
}

// ── What each placement gives ───────────────────────────────────────────────

test("a placement gives a port every address where its peers reach it over the placement's network, at the port's own number", async () => {
  const c = await parsed(bundle("web", {
    rows: placed("compose", "compose") + placed("k8s", "kubernetes") + placed("kn", "knative") + placed("run", "cloudRun"),
  }));
  for (const env of ["compose", "k8s", "kn", "run"]) {
    // admin's expose is "none": nothing outside the process reaches it.
    assert.deepEqual(addressesIn(c, "web", env), { http: `${EVERY_ADDRESS}:8080`, admin: `${LOOPBACK}:9090` }, env);
  }
  // An edge port is reached over the same network, and from outside too.
  const edge = await parsed(bundle("web", { expose: "edge", rows: placed("compose", "compose") }));
  assert.deepEqual(addressesIn(edge, "web", "compose"), { http: "0.0.0.0:8080", admin: "127.0.0.1:9090" });
});

test("a port listens on loopback where nothing outside its process's network namespace may reach it", async () => {
  // A microVM guest: the runner presents each port it grants at the guest's
  // loopback (confinement/v1 §6).
  const vm = await parsed(bundle("web", { external: MICROVM, rows: placed("local", "microvm") }));
  assert.deepEqual(addressesIn(vm, "web", "local"), { http: "127.0.0.1:8080", admin: "127.0.0.1:9090" });
  // A compose bundle in another's namespace: its one peer reaches it there
  // (ADR-0075 §8).
  const shared = await parsed(
    bundle("router", { rows: placed("compose", "compose") }),
    bundle("web", { numbers: [8081, 9091], rows: placed("compose", "compose", 'sharesNetworkOf = "router"') }),
  );
  assert.deepEqual(addressesIn(shared, "web", "compose"), { http: "127.0.0.1:8081", admin: "127.0.0.1:9091" });
  assert.deepEqual(addressesIn(shared, "router", "compose"), { http: "0.0.0.0:8080", admin: "127.0.0.1:9090" });
  // The dev launcher runs each bundle as a process on this host, where the
  // others reach it on loopback.
  const { ports } = hostAddresses(named(shared, "router"));
  assert.deepEqual(Object.fromEntries(ports), { http: { host: LOOPBACK, number: 8080 }, admin: { host: LOOPBACK, number: 9090 } });
});

test("a port listens on its own number where a placement has peers dial another", async () => {
  // Peers dial http on 80 here (ADR-0074 §7), and the process still binds its
  // own number, which the platform maps 80 to.
  const dialled = await parsed(bundle("web", { rows: placed("k8s", "kubernetes", '\n[[bundles.placements.ports]]\nname = "http"\nport = 80\n') }));
  assert.deepEqual(addressesIn(dialled, "web", "k8s"), { http: "0.0.0.0:8080", admin: "127.0.0.1:9090" });
});

test("a bundle with no placement rows runs where cloister ran it before placements: a microVM guest on loopback, anything else under compose on a network of its own", async () => {
  const vm = await parsed(bundle("web", { external: MICROVM }));
  const compose = await parsed(bundle("web"));
  for (const env of ["compose", "local", "anything"]) {
    assert.deepEqual(addressesIn(vm, "web", env), { http: "127.0.0.1:8080", admin: "127.0.0.1:9090" }, env);
    assert.deepEqual(addressesIn(compose, "web", env), { http: "0.0.0.0:8080", admin: "127.0.0.1:9090" }, env);
  }
});

test("a port served on a unix socket has no host or number, so no address is given for it", async () => {
  const c = await parsed(bundle("web", { ports: SOCKET, rows: placed("compose", "compose") }));
  assert.deepEqual(addressesIn(c, "web", "compose"), { http: "0.0.0.0:8080", admin: "127.0.0.1:9090" });
  assert.deepEqual([...hostAddresses(named(c, "web")).ports.keys()], ["http", "admin"]);
});

test("what a connection reaches on this host is its compose target's port where a run on this host gives it, so a dialer reads the address the listener's args name", async () => {
  /** A connection from client named `name`, with one target in `env`, its rows `body`. */
  const connection = (name, body, env = "compose") => `
[[connections]]
from = "client"
name = "${name}"
appProtocol = "art.http"

[[connections.targets]]
env = "${env}"
${body}
`;
  const c = await parsed(
    bundle("client"),
    bundle("web", { ports: SOCKET, numbers: [8081, 9091] }),
    connection("tcp", 'bundle = "web"\nport = "http"'),
    connection("sock", 'bundle = "web"\nport = "ctl"'),
  );
  const tcp = hostTarget(c, "client", "tcp");
  assert.equal(tcp.problem, null);
  assert.deepEqual(tcp.address, hostAddresses(named(c, "web")).ports.get("http"));
  assert.deepEqual(tcp.address, { host: LOOPBACK, number: 8081 });
  const sock = hostTarget(c, "client", "sock");
  assert.equal(sock.address, null);
  assert.equal(sock.port.socket, "/run/t/web/s.sock");
  const none = { problem: 'which has no target for env "compose", the one a run on this host runs' };
  assert.deepEqual(hostTarget(c, "client", "undeclared"), none);

  // Only a pod of its cluster resolves a Service's name, and a connection
  // with no compose target has nothing a run on this host starts.
  const cache = (namespace) => `\n[connections.targets.kubernetesService]\nname = "cache"\nnamespace = "${namespace}"\nport = 6379`;
  const pods = await parsed(
    bundle("client", { rows: placed("compose", "kubernetes") + placed("prod", "kubernetes") }),
    connection("cache", cache("platform")),
    connection("elsewhere", cache("prod-platform"), "prod"),
  );
  assert.deepEqual(hostTarget(pods, "client", "cache"), {
    problem: 'which reaches Service "cache" in namespace "platform" in env "compose". Only a pod of that cluster resolves its name, and a run on this host runs bundles on this host',
  });
  assert.deepEqual(hostTarget(pods, "client", "elsewhere"), none);
});

// ── Reading a token, and writing what it names ──────────────────────────────

test("a token is ${CLOISTER_ADDR_<port>}, ${CLOISTER_HOST_<port>} or ${CLOISTER_PORT_<port>}, anywhere in an argument, and ${CLOISTER_ begins nothing else", () => {
  const forms = (arg) => addressTokens(arg).tokens.map((t) => [t.form, t.port, arg.slice(t.at, t.end)]);
  assert.deepEqual(forms(`--bind=${token("HOST", "admin")}:${token("PORT", "admin")}`), [
    ["HOST", "admin", "${CLOISTER_HOST_admin}"],
    ["PORT", "admin", "${CLOISTER_PORT_admin}"],
  ]);
  assert.deepEqual(forms(token("ADDR", "http") + token("ADDR", "grpc-web")), [
    ["ADDR", "http", "${CLOISTER_ADDR_http}"],
    ["ADDR", "grpc-web", "${CLOISTER_ADDR_grpc-web}"],
  ]);
  // The index of the first ${CLOISTER_ that begins no token.
  for (const [arg, at] of [
    ["${CLOISTER_ADDR_http", 0],
    ["--x=${CLOISTER_ADDRESS_http}", 4],
    ["${CLOISTER_ADDR_HTTP}", 0],
    ["${CLOISTER_ADDR_}", 0],
    [`${token("PORT", "http")}\${CLOISTER_`, token("PORT", "http").length],
  ]) {
    assert.equal(addressTokens(arg).problem, at, arg);
  }
  // Any other $ is no token, and is passed as written.
  assert.deepEqual(addressTokens("$HOME ${PATH} ${CLOISTER} $CLOISTER_ADDR_http"), { tokens: [], problem: null });
});

test("a start writes each token as the placement gives its port, and every other argument as written", async () => {
  const args = ["serve", "--listen", token("ADDR", "http"), `--admin=${token("HOST", "admin")}:${token("PORT", "admin")}`, "$HOME", "${PATH}"];
  const c = await parsed(bundle("web", { args, external: MICROVM, rows: placed("compose", "compose") + placed("local", "microvm") }));
  const web = named(c, "web");
  assert.deepEqual(startOf(web.kind.external, listenAddresses(web, "compose")).args, ["serve", "--listen", "0.0.0.0:8080", "--admin=127.0.0.1:9090", "$HOME", "${PATH}"]);
  assert.deepEqual(startOf(web.kind.external, listenAddresses(web, "local")).args, ["serve", "--listen", "127.0.0.1:8080", "--admin=127.0.0.1:9090", "$HOME", "${PATH}"]);
  // A reader that gives no placement's addresses is refused, as is one for
  // an env the bundle is not placed in.
  assert.throws(() => startOf(web.kind.external), /^Error: args\[2\] names the address of port "http", which its placement gives, and no placement's addresses were given \(ADR-0078 §5\)$/);
  assert.throws(() => startOf(web.kind.external, listenAddresses(web, "prod")), /^Error: bundle "web" in env "prod", where it is not placed: args\[2\] names the address of port "http", which no placement gives here/);
  // An argument with no token needs none.
  assert.deepEqual(startOf({ args: ["serve", "$HOME"] }).args, ["serve", "$HOME"]);
});

test("a program told where to listen by a variable is told, in every placement, what its arguments would tell it (ADR-0078 §5, amended 2026-12-27)", async () => {
  const c = await parsed(bundle("web", {
    args: ["--listen", token("ADDR", "http")],
    external: MICROVM + variable("LISTEN", token("ADDR", "http")) + variable("ADMIN", `http://${token("HOST", "admin")}:${token("PORT", "admin")}/metrics`) + variable("NOTE", "$HOME ${PATH} $(LISTEN)"),
    rows: placed("compose", "compose") + placed("kind", "kubernetes") + placed("run", "knative", '\n[[bundles.placements.ports]]\nname = "http"\nport = 80\n') + placed("local", "microvm"),
  }));
  const web = named(c, "web");
  const lowered = (workload, env) => {
    const text = workload(web, { bundles: c.bundles.map(checkableBundle), connections: [], env, declared: c });
    const [container] = objectsIn(text).map(({ spec }) => spec.template?.spec.containers).find(Boolean);
    return [container.args[1], ...container.env.map(({ value }) => value)];
  };
  const service = readCompose(emitCompose(c)).services.web;
  assert.deepEqual([service.command[1], ...service.environment], ["0.0.0.0:8080", "LISTEN=0.0.0.0:8080", "ADMIN=http://127.0.0.1:9090/metrics", "NOTE=$HOME ${PATH} $(LISTEN)"]);
  // kubelet reads each $$ as one $ (kubelet-values.mjs).
  for (const [workload, env] of [[kubernetesWorkload, "kind"], [knativeWorkload, "run"]]) {
    assert.deepEqual(lowered(workload, env), ["0.0.0.0:8080", "0.0.0.0:8080", "http://127.0.0.1:9090/metrics", "$$HOME $${PATH} $$(LISTEN)"], env);
  }
  const guest = listenAddresses(web, "local");
  assert.deepEqual(startOf(web.kind.external, guest).args[1], "127.0.0.1:8080");
  assert.deepEqual(lowerEnvironment("web", web.kind.external.env, new Map(), guest), [
    { name: "LISTEN", value: "127.0.0.1:8080" }, { name: "ADMIN", value: "http://127.0.0.1:9090/metrics" }, { name: "NOTE", value: "$HOME ${PATH} $(LISTEN)" },
  ]);
  // A reader that gives no placement's addresses is refused by the row's name.
  assert.throws(() => rowValue(web.kind.external.env[0]), new Error('env "LISTEN" names the address of port "http", which its placement gives, and no placement\'s addresses were given (ADR-0078 §5)'));
  assert.throws(() => rowValue(web.kind.external.env[0], listenAddresses(web, "prod")), new Error('bundle "web" in env "prod", where it is not placed: env "LISTEN" names the address of port "http", which no placement gives here (ADR-0078 §5)'));
});

test("compose writes the address it gives: every address on the service's own networks, loopback in another's namespace", async () => {
  const args = ["serve", "--listen", token("ADDR", "http")];
  const c = await parsed(
    bundle("router", { args, rows: placed("compose", "compose") }),
    bundle("web", { args, numbers: [8081, 9091], rows: placed("compose", "compose", 'sharesNetworkOf = "router"') }),
  );
  const { services } = parseYaml(emitCompose(c));
  assert.deepEqual(services.router.command, ["serve", "--listen", "0.0.0.0:8080"]);
  assert.deepEqual(services.web.command, ["serve", "--listen", "127.0.0.1:8081"]);
  assert.equal(services.web.network_mode, "service:router");
});

// ── What cluster.toml refuses ───────────────────────────────────────────────

test("an argument, or an env row's value, that names what no placement can give is refused when cluster.toml is parsed, for every placement", async () => {
  const cases = [
    ["--listen=${CLOISTER_ADDRESS_http}", "",
      'holds "${CLOISTER_" at character 9 where no address token begins. It begins ${CLOISTER_ADDR_<port>}, ${CLOISTER_HOST_<port>} or ${CLOISTER_PORT_<port>}, <port> being the name of one of the bundle\'s TCP ports, and nothing else (ADR-0078 §5)'],
    [token("ADDR", "grpc"), "",
      'names ${CLOISTER_ADDR_grpc}, but bundle "web" declares no port "grpc" (its TCP ports: http, admin). Declare it in [[bundles.ports]] (ADR-0078 §5)'],
    [token("HOST", "ctl"), SOCKET,
      'names ${CLOISTER_HOST_ctl}, but port "ctl" is the unix socket "/run/t/web/s.sock", which has no host or number: name its path (ADR-0078 §5)'],
  ];
  for (const [written, ports, message] of cases) {
    for (const kind of ["compose", "microvm", "kubernetes", "knative", "cloudRun"]) {
      // A socket is compose's alone (ADR-0075 §11), so it is refused there first.
      if (ports && kind !== "compose") continue;
      const external = kind === "microvm" ? MICROVM : "";
      const refusal = (fields) => parsed(bundle("web", { ports, rows: placed("env", kind), ...fields }));
      await assert.rejects(refusal({ args: ["serve", written], external }), new Error(`bundle "web" args[1] ${message}`), `${written}, ${kind}`);
      await assert.rejects(refusal({ external: external + variable("LISTEN", written) }), new Error(`bundle "web" env "LISTEN" value ${message}`), `${written}, ${kind}`);
    }
  }
});

test("${CLOISTER_ is read in args and an env row's value only, so it is refused in an entryPoint and in a row's name and path, where no placement would give it", async () => {
  const read = "which is read only in args and in an env row's value, where it names the address a placement gives one of the bundle's ports (ADR-0078 §5)";
  for (const [external, what] of [
    ['entryPoint = "/usr/bin/${CLOISTER_ADDR_http}"', "entryPoint"],
    [variable("${CLOISTER_ADDR_http}", "x"), 'env "${CLOISTER_ADDR_http}" name'],
    ['\n[[bundles.external.env]]\nname = "PEER"\nconnection = "peer"\npath = "/${CLOISTER_PORT_http}"\n', 'env "PEER" path'],
  ]) {
    await assert.rejects(parsed(bundle("web", { external, rows: placed("compose", "compose") })), new Error(`bundle "web" ${what} holds "\${CLOISTER_", ${read}`), what);
  }
});
