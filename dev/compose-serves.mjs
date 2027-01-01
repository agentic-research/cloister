#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/compose-serves.mjs [docker|podman] [recipe] — start a cluster this
// repository ships from the images it pins, and have its gateway serve what it
// declares (ADR-0075 §19).
//
// Every other test of a gateway's tools puts a stand-in in each upstream's
// place, and a stand-in serves what its author took the upstream to serve.
// This one runs what an operator runs, in a directory of its own:
//
//   1. the checkout's cluster.toml and its lock, or the scaffold `cloister
//      init` makes of the recipe named
//   2. `cloister artifacts pull` fetches the images it pins, and `cloister
//      cluster up` starts them
//   3. every service the compose file writes is running once the gateway
//      answers, and the same containers still run when the rest is done
//   4. the gateway relays the CA bundle of the cluster's own notme, and
//      answers a caller with no lease as it should: its health, the servers its
//      registry lists, notme's health, and a refusal of a call, since no
//      authority is pinned (dev/gateway-answers.mjs)
//
// and then with an authority of this script's in notme's place, its key pinned
// as an operator pins one (docs/deployment/cluster-in-a-pod.md):
//
//   5. a caller its lease admits is listed exactly the tools the declaration
//      names of each upstream a bundle of the cluster runs, and the gateway's
//      own
//   6. a tool of each upstream does what it is for, on the workspace the
//      cluster is given, which its owner alone may enter, and what is written
//      there is its owner's (ADR-0078 §3)
//   7. an address of each edge the graph says is held (`cloister cluster
//      graph`) answers its caller, and answers in no other bundle's network
//      namespace
//   8. `cloister cluster up` makes anew what is no longer as it was, and what
//      joined its network namespace (ADR-0091 §3), and nothing else: nothing,
//      where nothing has changed; each bundle the gateway dials, once
//      cluster.toml changes it; and each container, once it is killed, the
//      gateway last. Each bundle serves through the gateway as it did: a
//      gateway that went on running finds it where it is now, and so does one
//      that was started while it was gone (ADR-0075 §24). And the gateway
//      alone, once a route is taken out of cluster.toml: it serves that one
//      no more (ADR-0090 §4)
//
// A recipe whose gateway reaches no notme admits no call whatever key it is
// given (ADR-0053), so it is checked as far as 4.
//
// Needs docker with the compose plugin, or podman with a compose it runs, and
// the gateway's image, which no registry holds: `task image:load` first (with
// ENGINE=podman, for podman). Run from the repository root: `task
// smoke:compose-serves`. KEEP_CLUSTER=1 leaves the containers up.

import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";

import { COMPOSE_RUNTIMES } from "../cli/commands/cluster.mjs";
import { readCompose } from "../cli/lib/cluster/compose-file.mjs";
import { composeView } from "../cli/lib/cluster/compose-placement.mjs";
import { COMPOSE_ENV } from "../cli/lib/cluster/connections.mjs";
import { gatewayHost } from "../cli/lib/cluster/gateway-host.mjs";
import { clusterGraph } from "../cli/lib/cluster/graph.mjs";
import { envRowsOf } from "../cli/lib/cluster/hosts.mjs";
import { attachedAs, connectionEdgeOf, networkPlan } from "../cli/lib/cluster/http-networks.mjs";
import { readCluster } from "../cli/lib/cluster/cluster-directory.mjs";
import { startedAsScript } from "../cli/lib/started-as-script.mjs";
import { testAuthority, windowAt } from "../test/helpers/lease-cert.ts";
import { signedMcpRequest } from "../test/helpers/signed-request.ts";
import { engineAsked } from "./container-engine.mjs";
import { answersWithNoLease } from "./gateway-answers.mjs";
import { pythonImage } from "./python-image.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const CLI = join(ROOT, "bin/cloister.mjs");
const GATEWAY = "http://localhost:8787";
// Runs the authority's page.
const PYTHON = await pythonImage();
// Serves the CA bundle its environment holds at the path a gateway asks its
// notme for it (NOTME_BUNDLE_PATH, src/storage/notme-bundle-fetcher.ts).
const AUTHORITY = `
import http.server, os
class Page(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        page = os.environ["CA_BUNDLE"].encode() if self.path == "/internal/ca-bundle" else b""
        self.send_response(200 if page else 404)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(page)))
        self.end_headers()
        self.wfile.write(page)
http.server.ThreadingHTTPServer(("0.0.0.0", 8788), Page).serve_forever()
`;
// Dials every address it is given at once, and says what came of each: the
// name of the error, or that something listens there.
const DIAL = `
import json, socket, sys, threading
said = {}
def dial(address):
    host, port = address.rsplit(":", 1)
    try:
        socket.create_connection((host, int(port)), timeout=3).close()
        said[address] = "connected"
    except OSError as error:
        said[address] = type(error).__name__
dials = [threading.Thread(target=dial, args=[address]) for address in sys.argv[1:]]
for each in dials: each.start()
for each in dials: each.join()
print(json.dumps(said))
`;

/** The tools the declaration names of each upstream `placed` says a bundle runs, and of the gateway's own stores. */
export function declaredTools({ routes }, placed) {
  const named = new Map();
  for (const { kind } of routes.flatMap(({ kind: route }) => route.mcp?.backends ?? [])) {
    const { durableObject: own, mcpProxy: proxy } = kind;
    if (own) named.set(own.binding, [...(named.get(own.binding) ?? []), ...own.tools.map(({ name }) => name)]);
    if (proxy && placed.includes(proxy.serviceBinding)) {
      named.set(proxy.serviceBinding, [...(named.get(proxy.serviceBinding) ?? []), ...(proxy.claims ?? []).map((claim) => `${proxy.stripPrefix ?? ""}${claim}`)]);
    }
  }
  return named;
}

// What a tool of each upstream answers once it has done its work, in the
// order the tools are called. The workspace is at /work (ADR-0078 §3).
const TITLE = "compose-serves writes a bead";
export const WORK = {
  BEAD_STORE: [
    ["bead_create", { repo: "greet", title: TITLE }, (said) => said.includes(TITLE)],
    ["bead_search", { repo: "greet", query: TITLE }, (said) => said.includes(TITLE)],
  ],
  LSP_MCP: [
    ["find_defs", { token: "Greet" }, (said) => said.includes("greet.go")],
    ["propose", { writes: [{ kind: "create", path: "hello.txt", base: "absent", content: "hello\n" }] }, (said) => said.includes("hello.txt")],
  ],
  MACHE_MCP: [["mache_find_definition", { symbol: "Greet" }, (said) => said.includes("greet.go")]],
  ROSARY_BUNDLE: [
    ["rsry_bead_create", { repo_path: "/work", title: TITLE, files: ["greet.go"] }, (said) => said.includes(TITLE)],
    ["rsry_bead_search", { repo_path: "/work", query: TITLE }, (said) => said.includes(TITLE)],
  ],
};

/**
 * The declaration with an authority of this script's in its notme's place: the
 * bundle the gateway's host reaches under NOTME serves `bundle`, a CA bundle's
 * text, and the host is given the authority's public key, `key`, as an
 * operator gives it one.
 */
export function withAuthority(document, hostName, { key, bundle }) {
  const host = document.bundles.find(({ name }) => name === hostName);
  const { connection } = host.external.env.find(({ name }) => name === "NOTME");
  const { targets } = document.connections.find(({ from, name }) => from === hostName && name === connection);
  const notme = document.bundles.find(({ name }) => name === targets.find(({ env }) => env === "compose").bundle);
  notme.external = { ...notme.external, image: PYTHON, args: ["python3", "-c", AUTHORITY], env: [{ name: "CA_BUNDLE", value: bundle }] };
  host.external.env.push({ name: "INTERLACE_ROOT_PUBKEY", value: key });
  return document;
}

/**
 * The edges of a declared cluster that the graph says are held under compose,
 * each with the services whose network namespaces its ends are in, and where
 * the target answers there.
 */
export function heldEdges(declared) {
  const plan = networkPlan(composeView(declared).cluster);
  return clusterGraph(declared, COMPOSE_ENV).edges.filter(({ strength }) => strength === "capability").map(({ from, name }) => {
    const { kind, dialers, to, service = to, hostPort } = connectionEdgeOf(from, name, plan);
    return { name: `${from} → ${to} (${name})`, connection: name, kind, to, callers: dialers.map((dialer) => attachedAs(dialer, plan)), holder: attachedAs(service, plan), address: hostPort };
  });
}

/** `names`, and each service of a compose file that joins the network namespace of one of them. */
export const madeAnewWith = (names, services) =>
  Object.keys(services).filter((service) => names.includes(service) || names.some((name) => services[service].network_mode === `service:${name}`)).sort();

/** What the script is asked to run: a recipe, or none, on the engine named before it, or on docker. */
export function askedOf(argv) {
  const named = COMPOSE_RUNTIMES.some(({ bin }) => bin === argv[0]) ? 1 : 0;
  return { engine: engineAsked(argv.slice(0, named)), recipe: argv[named] };
}

/** Start the cluster, hold it to what it declares, and give the exit status. */
async function main(argv) {
  const { engine: { bin: ENGINE, args: COMPOSE }, recipe } = askedOf(argv);
  const say = (line) => console.log(`compose-serves: ${line}`);
  const failures = [];
  const check = (ok, line) => {
    if (ok) return say(`ok    ${line}`);
    console.error(`compose-serves: FAIL: ${line}`);
    failures.push(line);
  };
  const engine = (...args) => execFileSync(ENGINE, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer: 64 * 1024 * 1024 }).trim();
  const after = (ms) => new Promise((done) => setTimeout(done, ms));

  /** What `ask` answers once `enough` holds of it, or its last answer when `ms` have passed. */
  async function until(ms, ask, enough) {
    for (const deadline = Date.now() + ms; ; await after(1000)) {
      const answer = await ask();
      if (enough(answer) || Date.now() > deadline) return answer;
    }
  }

  const work = mkdtempSync(join(tmpdir(), "cloister-serves-"));
  const dir = join(work, "cluster");
  const workspace = join(work, "workspace");
  const env = { ...process.env, COMPOSE_CMD: [ENGINE, ...COMPOSE].join(" "), CLOISTER_WORKSPACE: workspace };

  /** Run the CLI on the cluster's directory, show what it says, and stop here if it fails. */
  function cloister(...args) {
    const run = spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env, cwd: dir });
    const said = `${run.stdout}${run.stderr}`.trim();
    if (said) console.log(said.replace(/^/gm, "    | "));
    if (run.status !== 0) throw new Error(`cloister ${args.slice(0, 2).join(" ")} ended with ${run.status}`);
  }

  const composeFile = join(dir, "cluster.compose.yaml");
  const compose = () => readCompose(readFileSync(composeFile, "utf8"), { env });

  /** Each service's containers, as the engine has them, by service. */
  function containers() {
    const { name } = compose();
    const ids = engine("ps", "--all", "--quiet", "--no-trunc", "--filter", `label=com.docker.compose.project=${name}`).split("\n").filter(Boolean);
    const rows = ids.length === 0 ? [] : JSON.parse(engine("container", "inspect", ...ids));
    return Map.groupBy(rows, (row) => row.Config.Labels["com.docker.compose.service"]);
  }

  /** Hold every service the file writes to one container that runs. */
  function allRun(when) {
    const found = containers();
    for (const service of Object.keys(compose().services)) {
      const [row, ...more] = found.get(service) ?? [];
      const state = row === undefined ? "has no container" : row.State.Running ? `runs, started ${row.State.StartedAt}` : `ended with ${row.State.ExitCode}`;
      check(row?.State.Running === true && row.RestartCount === 0 && more.length === 0, `${service} ${state} (${when})`);
    }
  }

  /**
   * Hold what has been made anew, or started again, since the engine said
   * `before` to the services of `names` and what joins one's network namespace.
   */
  function madeAnew(before, names, when) {
    const now = containers();
    const { services } = compose();
    const of = (rows, service) => JSON.stringify((rows.get(service) ?? []).map(({ Id, State }) => [Id, State.StartedAt]));
    const made = Object.keys(services).filter((service) => of(now, service) !== of(before, service)).sort();
    const expected = madeAnewWith(names, services);
    const ok = JSON.stringify(made) === JSON.stringify(expected);
    check(ok, `${when}: ${made.join(", ") || "nothing"} made anew${ok ? "" : `, and not ${expected.join(", ") || "nothing"}`}`);
  }

  /** GET a page of the gateway's: its status and its text, or why there is none. */
  async function page(path) {
    try {
      const answer = await fetch(`${GATEWAY}${path}`, { signal: AbortSignal.timeout(10_000) });
      return { status: answer.status, text: await answer.text() };
    } catch (error) {
      return { status: 0, text: String(error.cause ?? error) };
    }
  }

  /** Start the cluster as its files are, and wait for its gateway. */
  async function up() {
    cloister("cluster", "up", "--dir", dir, "-d");
    const health = await until(60_000, () => page("/health"), ({ status }) => status === 200);
    check(health.status === 200, `the gateway answers /health with ${health.status} ${health.text.slice(0, 200)}`);
  }

  /** What the services said, for a failure to show. */
  function logs() {
    for (const [service, rows] of containers()) {
      for (const { Id } of rows) {
        const { stdout, stderr } = spawnSync(ENGINE, ["logs", "--tail", "60", Id], { encoding: "utf8" });
        console.error(`--- ${service}\n${`${stdout}${stderr}`.trim().replace(/^/gm, "    | ")}`);
      }
    }
  }

  /** The CA bundle the gateway relays of its notme, asked for until it is given; null where the declaration relays none. */
  const caBundle = (declaration) => {
    const relay = declaration.routes.find(({ kind }) => kind.serviceBindingProxy?.binding === "NOTME");
    return relay ? until(30_000, () => page(`${relay.path}/internal/ca-bundle`), ({ status }) => status === 200) : null;
  };

  /** Start the cluster as its files declare it, and give the gateway's declaration. */
  async function asDeclared() {
    mkdirSync(workspace, { mode: 0o700 });
    writeFileSync(join(workspace, "greet.go"), 'package greet\n\n// Greet says hello.\nfunc Greet() string { return "hello" }\n');
    if (recipe) {
      execFileSync(process.execPath, [CLI, "init", "--recipe", recipe, "--out", dir], { stdio: "inherit" });
    } else {
      mkdirSync(dir);
      for (const file of ["cluster.toml", "cluster.lock.toml"]) copyFileSync(join(ROOT, file), join(dir, file));
      cloister("cluster", "generate", "--dir", dir);
    }
    cloister("artifacts", "pull", "--dir", dir, "--yes");
    engine("pull", "--quiet", PYTHON);

    say(`${recipe ? `recipe ${recipe}` : "this checkout's cluster"}, as it is declared, by ${ENGINE}`);
    await up();
    const declaration = JSON.parse(readFileSync(join(dir, "gateway/gateway.json"), "utf8"));
    const bundle = await caBundle(declaration);
    if (bundle) check(bundle.status === 200 && Object.keys(JSON.parse(bundle.text).keys ?? {}).length > 0, `the gateway relays the CA bundle of the cluster's own notme (${bundle.status} ${bundle.text.slice(0, 120)})`);
    for (const { ok, line } of await answersWithNoLease(GATEWAY, declaration)) check(ok, line);
    allRun("with the cluster as it is declared");
    cloister("cluster", "down", "--dir", dir);
    return declaration;
  }

  /** Start it with an authority of this script's in notme's place, and hold what it serves to its declaration. */
  async function asCalled(declaration) {
    say("the same cluster, with an authority of this script's in notme's place");
    const authority = await testAuthority();
    const document = parseToml(readFileSync(join(dir, "cluster.toml"), "utf8"));
    const { name: hostName } = gatewayHost(await readCluster(dir));
    const pinned = { key: authority.masterPubkeyB64Std, bundle: JSON.stringify(await authority.caBundle()) };
    writeFileSync(join(dir, "cluster.toml"), stringifyToml(withAuthority(document, hostName, pinned)));
    cloister("cluster", "generate", "--dir", dir);
    await up();
    allRun("once the gateway answers");
    const started = containers();

    /** One request of a caller the authority's lease admits, and the message that answers it. */
    const ask = async (method, params) => {
      const { request } = await signedMcpRequest({
        url: `${GATEWAY}/mcp`, method, params, tsMs: Date.now(), nonce: randomBytes(16),
        certB64: await authority.mint({ scope: "*" }, windowAt(Date.now(), 300)),
      });
      const answer = await fetch(request, { signal: AbortSignal.timeout(60_000) });
      return JSON.parse(await answer.text());
    };
    const { services } = compose();
    const { environment } = services[hostName];
    const AUTHORITIES = "CLOISTER_AUTHORITIES=";
    const placed = Object.keys(JSON.parse(environment.find((row) => row.startsWith(AUTHORITIES)).slice(AUTHORITIES.length)));
    const named = declaredTools(declaration, placed);
    const wanted = [...named.values()].flat().sort();
    const names = ({ result }) => (result?.tools ?? []).map(({ name }) => name).sort();
    const listing = await until(60_000, () => ask("tools/list", {}), (answer) => JSON.stringify(names(answer)) === JSON.stringify(wanted));
    const listed = names(listing);
    if (listing.error) check(false, `the gateway lists its tools (${JSON.stringify(listing.error)})`);
    for (const [binding, tools] of named) {
      const missing = tools.filter((name) => !listed.includes(name));
      check(missing.length === 0, `${binding}: ${tools.length - missing.length} of the ${tools.length} tools declared are listed${missing.length > 0 ? `; not ${missing.join(", ")}` : ""}`);
    }
    const more = listed.filter((name) => !wanted.includes(name));
    check(more.length === 0, `the gateway lists no tool the declaration does not name${more.length > 0 ? `: ${more.join(", ")}` : ""}`);

    /** Call one tool as its row of WORK says: whether it did its work, and what it said. */
    const does = async ([name, args, done]) => {
      const { result, error } = await ask("tools/call", { name, arguments: args });
      const said = (result?.content ?? []).map(({ text }) => text ?? "").join("\n");
      return { ok: error === undefined && result.isError !== true && done(said), line: `${name} ${JSON.stringify(args)} answers ${JSON.stringify(error ?? said).slice(0, 400)}` };
    };
    for (const binding of named.keys()) {
      if (!(binding in WORK)) check(false, `${binding}: this script calls no tool of it`);
      for (const row of WORK[binding] ?? []) {
        const { ok, line } = await does(row);
        check(ok, line);
      }
    }
    const written = readdirSync(workspace, { recursive: true }).filter((path) => path !== "greet.go");
    const others = written.filter((path) => lstatSync(join(workspace, path)).uid !== process.getuid());
    check(written.length > 0 && others.length === 0, `the ${written.length} files and directories written into the workspace are its owner's${others.length > 0 ? `; not ${others.join(", ")}` : ""}`);

    // A probe joins each network namespace of the cluster and dials every
    // held edge's target, by its name and at each address its container has.
    const cluster = await readCluster(dir);
    const edges = heldEdges(cluster);
    for (const { name, kind } of edges) if (kind !== "network") check(false, `${name}: held by a ${kind}, which this script does not try`);
    const dialled = edges.filter(({ kind }) => kind === "network");
    const rows = containers();
    const addressesOf = ({ holder, address }) => {
      const port = address.slice(address.lastIndexOf(":"));
      return [address, ...Object.values(rows.get(holder)[0].NetworkSettings.Networks).map(({ IPAddress }) => `${IPAddress}${port}`)];
    };
    const targets = [...new Set(dialled.flatMap(addressesOf))];
    const namespaces = Object.keys(services).filter((service) => services[service].network_mode === undefined);
    const heard = await Promise.all(namespaces.map(async (service) => {
      const { stdout } = await promisify(execFile)(ENGINE, ["run", "--rm", "--network", `container:${rows.get(service)[0].Id}`, PYTHON, "python3", "-c", DIAL, ...targets]);
      return [service, JSON.parse(stdout)];
    }));
    for (const edge of dialled) {
      for (const [service, said] of heard) {
        if (service === edge.holder) continue;
        const answers = addressesOf(edge).map((address) => `${address} ${said[address]}`).join(", ");
        const connected = addressesOf(edge).map((address) => said[address] === "connected");
        if (edge.callers.includes(service)) check(connected[0], `${edge.name}: its caller, ${service}, dials ${answers}`);
        else check(!connected.includes(true), `${edge.name}: ${service} dials ${answers}`);
      }
    }
    allRun("when the rest is done");
    madeAnew(started, [], "since the cluster was started");
    await up();
    madeAnew(started, [], "`cloister cluster up` with nothing changed");

    const bound = envRowsOf(cluster.bundles.find(({ name }) => name === hostName));
    /** Hold the bundle `name` to what the last of its tools does through the gateway, and notme to its CA bundle, once it has started. */
    const serves = async (name, when) => {
      const edge = edges.find(({ to }) => to === name);
      const binding = bound.find(({ connection }) => edge !== undefined && connection === edge.connection)?.name;
      if (binding === "NOTME") {
        const bundle = await caBundle(declaration);
        if (bundle) check(bundle.text === pinned.bundle, `${when}: the gateway relays its CA bundle (${bundle.status})`);
        return;
      }
      if (!(binding in WORK)) return;
      const { ok, line } = await until(30_000, () => does(WORK[binding].at(-1)), (answer) => answer.ok);
      check(ok, `${when}: ${line}`);
    };

    // What cluster.toml changes is made anew while the gateway goes on running.
    // On podman its name has another address then.
    const dials = edges.filter(({ callers }) => callers.includes(hostName)).map(({ to }) => to);
    const changing = parseToml(readFileSync(join(dir, "cluster.toml"), "utf8"));
    for (const { external } of changing.bundles.filter(({ name }) => dials.includes(name))) external.env = [...(external.env ?? []), { name: "COMPOSE_SERVES", value: "changed" }];
    writeFileSync(join(dir, "cluster.toml"), stringifyToml(changing));
    cloister("cluster", "generate", "--dir", dir);
    const unchanged = containers();
    await up();
    madeAnew(unchanged, dials, `\`cloister cluster up\` with ${dials.join(", ")} changed in cluster.toml`);
    for (const name of dials) await serves(name, `${name} was changed and started again`);

    // Each container in turn, and what its bundle does through the gateway once
    // `cluster up` has started what was killed. The gateway is started again
    // while the container is gone, so it has nothing kept of it, neither what
    // the upstream lists nor its notme's page, and no address. It is killed
    // last.
    for (const service of [...Object.keys(services).filter((name) => name !== hostName), hostName]) {
      engine("kill", containers().get(service)[0].Id);
      if (service !== hostName) {
        engine("restart", "-t", "1", containers().get(hostName)[0].Id);
        const health = await until(60_000, () => page("/health"), ({ status }) => status === 200);
        check(health.status === 200, `the gateway, started again while ${service} is gone, answers /health with ${health.status}`);
      }
      const before = containers();
      await up();
      madeAnew(before, [service], `\`cloister cluster up\` with ${service} killed`);
      const bundle = services[service].labels.find((label) => label.startsWith("cloister.bundle=")).slice("cloister.bundle=".length);
      await serves(bundle, `${service} was killed and started again`);
    }
    const lists = (answer) => JSON.stringify(names(answer)) === JSON.stringify(wanted);
    const again = await until(60_000, () => ask("tools/list", {}), lists);
    check(lists(again), `each was killed and started again, the gateway last, and it lists ${names(again).length} of the ${wanted.length} tools`);
    allRun("once each was killed and started again");

    // The gateway's routes are in no file that compose reads.
    const edited = parseToml(readFileSync(join(dir, "cluster.toml"), "utf8"));
    const registry = edited.routes.find(({ kind }) => kind === "wellKnownMcpRegistry");
    const servers = `${registry.path}/v0.1/servers`;
    const was = await page(servers);
    edited.routes = edited.routes.filter((route) => route !== registry);
    writeFileSync(join(dir, "cluster.toml"), stringifyToml(edited));
    cloister("cluster", "generate", "--dir", dir);
    const withIt = containers();
    await up();
    madeAnew(withIt, [hostName], "`cloister cluster up` with a route taken out of cluster.toml");
    await until(60_000, () => page("/health"), ({ status }) => status === 200);
    const is = await page(servers);
    check(was.status === 200 && is.status === 404, `the gateway answers ${servers} with ${was.status}, and with ${is.status} once its route is taken out`);
  }

  let called = false;
  try {
    const declaration = await asDeclared();
    called = envRowsOf(gatewayHost(await readCluster(dir))).some(({ name }) => name === "NOTME");
    if (called) await asCalled(declaration);
    else say("its gateway reaches no notme, so it admits no call (ADR-0053), and there is no more to ask of it");
  } catch (error) {
    check(false, error.stack);
  } finally {
    if (failures.length > 0) logs();
    if (process.env.KEEP_CLUSTER === "1") {
      say(`left running: ${ENGINE} ${COMPOSE.join(" ")} -f ${composeFile} down --volumes`);
    } else {
      spawnSync(ENGINE, [...COMPOSE, "-f", composeFile, "down", "--volumes", "--remove-orphans"], { stdio: "ignore", env });
      rmSync(work, { recursive: true, force: true });
    }
  }
  if (failures.length > 0) {
    console.error(`compose-serves: ${failures.length} of its checks failed:\n${failures.map((line) => `  - ${line.split("\n")[0]}`).join("\n")}`);
    return 1;
  }
  say(`PASS: ${recipe ? `a scaffold of ${recipe}` : "this checkout's cluster"} runs from the images it pins${called ? ", and its gateway serves every tool it declares of them" : ""}`);
  return 0;
}

if (startedAsScript(import.meta)) process.exitCode = await main(process.argv.slice(2));
