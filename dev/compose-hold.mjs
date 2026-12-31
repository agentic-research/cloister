#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// dev/compose-hold.mjs — start what `emit-compose` writes, and see that the
// graph's word for each connection is true of running containers (ADR-0075
// §5, §6, §11).
//
// Every other test of this stops at the YAML. This one runs it:
//
//   1. test/e2e/compose-hold/cluster.toml is emitted as a compose file
//   2. the compose of the engine it is given, docker or podman, starts it
//   3. for every connection to a socket, EVERY other container tries to
//      connect
//
// (and, first, compose parses every compose file the repository commits)
//
// and each attempt must come out the way `cloister cluster graph` says:
//
//   - a declared caller connects
//   - where the graph says `capability`, a bundle with no connection is
//     refused, and refused because the path does not exist in its container
//   - where the graph says `none` and names who else can open the socket,
//     that bundle really can
//   - one tenant's instance of a `perTenant` bundle cannot open another's
//     socket or reach its port, and a connection reaches the one tenant its
//     env row names (§12, §20)
//   - the env row bound to each connection holds an address that answers:
//     a URL, or the path of a port served on a unix socket (ADR-0075 §11).
//     So does a row whose text names where one is dialled (ADR-0078 §5)
//   - a target reached over HTTP answers its declared callers, and no one
//     else has a route: by its name, at its addresses, or through the host
//     at the published port (ADR-0075 §6). What it dials itself reaches it,
//     since a network joins its two ends both ways, as the graph says
//   - a container the graph says is kept from hosts outside the cluster has
//     no route to one's address and finds none for its name, and any other
//     reaches one: a bundle that declares that it calls them, and one whose
//     port is published (ADR-0078 §10). The host outside is the registry the
//     images came from
//   - a container that is kept in reaches nothing the engine's host serves on
//     every address, at any IPv4 address of the host's, and has no IPv6 address
//     but the link-local one podman gives each container (ADR-0078 §13). The
//     host of podman run as root answers it at its address on their network, as
//     the graph says. That of an engine run as root answers one with a way out
//   - each program has the rights of root's that its bundle declares, and no
//     others, though its image starts it as root (ADR-0078 §11): by what the
//     kernel says of it, and by what a program there is refused. One that
//     needs root gives a directory to a user of its own and goes on as that
//     user, and one that keeps the right its port asks for listens below 1024
//   - each container is given the command, entrypoint, environment and
//     labels the file says, as compose reads it (compose-file.mjs), with the
//     fixture's `$` values among them: compose interpolates every value, and
//     the emitter escapes what it would read as a variable
//
// The refusals are what matter. Without them this would pass on a compose
// file that mounts everything everywhere, and `capability` would be a word.
// So the run fails if it observed no refusal, or no named bundle getting in.
//
// Needs the engine, and the compose it runs. Run from the repository root:
// `task smoke:compose-hold`, or `task smoke:compose-hold -- podman`.
// KEEP_CLUSTER=1 leaves the containers up.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { once } from "node:events";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { networkInterfaces, release, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { emitCompose } from "../cli/lib/cluster/emit-compose.mjs";
import { readCompose } from "../cli/lib/cluster/compose-file.mjs";
import { clusterGraph, renderGraph } from "../cli/lib/cluster/graph.mjs";
import { composeView } from "../cli/lib/cluster/compose-placement.mjs";
import { PUBLISH_ADDRESS, connectionEdgeOf, edgePortsOf, networkPlan } from "../cli/lib/cluster/http-networks.mjs";
import { bundleServices, connectionSocketExposure, socketPlan } from "../cli/lib/cluster/socket-dirs.mjs";
import { COMPOSE_ENV, connectionsNamedIn, normalizeConnections } from "../cli/lib/cluster/connections.mjs";
import { placedEnvRows } from "../cli/lib/cluster/hosts.mjs";
import { needsRoot, rightsOf } from "../cli/lib/cluster/privileges.mjs";
import { parseTomlToCluster } from "../cli/lib/cluster/toml-to-cluster.mjs";
import { containerUsers } from "../cli/lib/cluster/workspace-user.mjs";
import { engineAsked } from "./container-engine.mjs";

const { bin: ENGINE, args: COMPOSE } = engineAsked();
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const INPUT = join(ROOT, "test/e2e/compose-hold/cluster.toml");
const say = (line) => console.log(`compose-hold: ${line}`);
const fail = (line) => { console.error(`compose-hold: FAIL: ${line}`); process.exitCode = 1; };

const declared = await parseTomlToCluster(readFileSync(INPUT, "utf8"));
const view = composeView(declared);
const graph = clusterGraph(declared, COMPOSE_ENV);
const work = mkdtempSync(join(tmpdir(), "cloister-compose-hold-"));
const file = join(work, "cluster.compose.yaml");
writeFileSync(file, emitCompose(declared));
say(`wrote ${file}`);
console.log(renderGraph(graph));

const engine = (...args) => execFileSync(ENGINE, args, { stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
const compose = (...args) => engine(...COMPOSE, "-f", file, ...args);
/** Whether the engine runs as this machine's root, by what it says of itself. */
const AS_ROOT = ["same", "remapped"].includes(containerUsers(JSON.parse(engine("info", "--format", "{{json .}}")), release()));
/** The engine whose host has an address on an internal network, and answers there (ADR-0078 §13). */
const PODMAN_AS_ROOT = AS_ROOT && ENGINE === "podman";
// A service's one container, by the name compose gave it within the file's
// project: the file names none (ADR-0078 §7).
function containerOf(service) {
  const ids = compose("ps", "--quiet", service).split("\n").filter(Boolean);
  if (ids.length !== 1) throw new Error(`"${service}" has ${ids.length} containers, not one`);
  return ids[0];
}

/** What `script`, in Python, prints when it is run inside `service`'s container. */
function inside(service, script, ...args) {
  const run = spawnSync(ENGINE, [...COMPOSE, "-f", file, "exec", "-T", service, "python3", "-c", script, ...args], { encoding: "utf8" });
  if (run.status !== 0) throw new Error(`could not run the attempt inside "${service}": ${run.stderr.trim() || `exit ${run.status}`}`);
  return run.stdout.trim();
}

// One line of Python, run inside a container: connect, read the greeting, and
// print either what came back or the NAME of the error. The name is the
// evidence: FileNotFoundError means the path is not in this container at all.
const TRY = 'import socket,sys\ns=socket.socket(socket.AF_UNIX)\ns.settimeout(5)\ntry:\n    s.connect(sys.argv[1])\n    print("connected:" + s.recv(16).decode())\nexcept OSError as e:\n    print("refused:" + type(e).__name__)\n';
const attempt = (service, socketPath) => inside(service, TRY, socketPath);

// Every compose file this repository commits is one the emitter wrote. Have
// compose itself parse each: a mount line or a volume it cannot read fails
// here, not on someone's `compose up`.
const committed = execFileSync("git", ["-C", ROOT, "ls-files", "--", "cluster.compose.yaml", "recipes/*/cluster.compose.yaml"], { encoding: "utf8" }).split("\n").filter(Boolean);
if (committed.length < 2) fail(`expected this repository's compose file and its recipes', found ${committed.length}`);
for (const path of committed) {
  const parsed = spawnSync(ENGINE, [...COMPOSE, "-f", join(ROOT, path), "config", "--quiet"], { encoding: "utf8" });
  if (parsed.status === 0) say(`ok    compose parses     ${path}`);
  else fail(`${ENGINE}'s compose cannot read ${path}: ${parsed.stderr.trim()}`);
}

// The same over HTTP: fetch each of some URLs from inside a container.
const GET = 'import json,sys,urllib.request\ndef got(url):\n    try:\n        return "http:%d" % urllib.request.urlopen(url, timeout=3).status\n    except Exception as e:\n        return "refused:" + type(getattr(e, "reason", e)).__name__\nprint(json.dumps([got(url) for url in sys.argv[1:]]))\n';
const fetchEach = (service, urls) => JSON.parse(inside(service, GET, ...urls));
const fetchFrom = (service, url) => fetchEach(service, [url])[0];
/** The engine's record of `service`'s container. */
const containerRecord = (service) => JSON.parse(engine("container", "inspect", containerOf(service)))[0];
/**
 * The addresses of the engine's host that `service`'s container may dial: the
 * one on each network the container is on (`there`), which an internal network
 * of Docker's has none of (ADR-0078 §13), and then each other IPv4 one that
 * this machine has. Podman writes a network's record its own way.
 */
function hostAddresses(service) {
  const there = Object.keys(containerRecord(service).NetworkSettings.Networks).flatMap((name) => {
    const [network] = JSON.parse(engine("network", "inspect", name));
    return network.subnets?.[0]?.gateway ?? network.IPAM?.Config?.[0]?.Gateway ?? [];
  });
  const own = Object.values(networkInterfaces()).flatMap((rows) => rows ?? []).filter(({ family, internal }) => family === "IPv4" && !internal).map(({ address }) => address);
  return { there, every: [...new Set([...there, ...own])] };
}
/** What `service` is answered at `port` of each address of the host's: `[address, answer]`. */
function askHost(service, addresses, port) {
  const answers = fetchEach(service, addresses.map((address) => `http://${address}:${port}/`));
  return addresses.map((address, i) => /** @type {const} */ ([address, answers[i]]));
}
/** Several of those in one line. */
const answered = (asked) => asked.map(([address, answer]) => `${address} ${answer}`).join(", ");
// The networks a container has an IPv6 address on, its loopback aside. One that
// is for its own link alone is marked: podman gives each container that one.
const IPV6 = 'import os\nlisted="/proc/net/if_inet6"\nrows=[line.split() for line in open(listed)] if os.path.exists(listed) else []\nprint(" ".join(name+("(link)" if scope=="20" else "") for _,_,_,scope,_,name in rows if name!="lo"))\n';
// A host outside the cluster: a connection to one's address, and a look-up of
// its name.
const LEAVE = 'import errno,socket,sys\nname,address=sys.argv[1:]\ns=socket.socket()\ns.settimeout(5)\ntry:\n    s.connect((address,443))\n    at="connected"\nexcept OSError as e:\n    at=errno.errorcode.get(e.errno,type(e).__name__)\ntry:\n    socket.getaddrinfo(name,443)\n    by="found"\nexcept socket.gaierror:\n    by="not found"\nprint(at+", "+by)\n';
// What the kernel says a container's first process may do as root: the rights
// it or anything it starts could ever have, and whether one could be gained.
// Then what a program there comes to that opens a raw socket, changes a file's
// owner, and goes on as another user.
const RIGHTS = 'import json,os,socket,tempfile\nsaid=dict(line.split(":",1) for line in open("/proc/1/status"))\nmade=tempfile.mkstemp()[1]\ndef tried(what):\n    try:\n        what()\n        return "done"\n    except PermissionError:\n        return "refused"\nprint(json.dumps({"user":int(said["Uid"].split()[1]),"rights":int(said["CapBnd"],16),"gains":int(said["NoNewPrivs"])==0,"raw":tried(lambda:socket.socket(socket.AF_PACKET,socket.SOCK_RAW)),"chown":tried(lambda:os.chown(made,1,1)),"setuid":tried(lambda:os.setuid(1))}))\n';
/** The kernel's number for each of root's rights that a bundle may keep. */
const RIGHT = { CHOWN: 0, DAC_OVERRIDE: 1, FOWNER: 3, FSETID: 4, KILL: 5, SETGID: 6, SETUID: 7, NET_BIND_SERVICE: 10 };
/** What the engine's host serves on every address, for a container that asks for it: a process of its own, since each attempt blocks this one. */
async function serveOnHost() {
  const child = spawn(process.execPath, ["-e", 'const s = require("node:http").createServer((_, r) => r.end("host")).listen(0, "0.0.0.0", () => console.log(s.address().port))'], { stdio: ["ignore", "pipe", "inherit"] });
  const [printed] = await once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
  return { child, port: Number(String(printed)) };
}

// The emitter writes `pull_policy: never`, so the images are fetched here:
// the ones the file runs, as the emitter decided each (ADR-0083 §1), listed
// by compose. A Worker inside another bundle's workerd has no service: it
// runs in its host's image (ADR-0089 §3).
const images = new Set(compose("config", "--images").split("\n").filter(Boolean));
for (const image of images) {
  say(`pulling ${image}`);
  execFileSync(ENGINE, ["pull", "--quiet", image], { stdio: "inherit" });
}

const host = await serveOnHost();
let refusals = 0;
let namedEntries = 0;
let declaredOk = 0;
let published = 0;
let unpublished = 0;
let bothWays = 0;
let keptIn = 0;
let hostReached = 0;
let calledOut = 0;
let notKept = 0;
let ofRoot = 0;
let ofAPort = 0;
let ofNone = 0;
try {
  compose("up", "--detach", "--wait");
  const services = compose("config", "--services").split("\n").filter(Boolean).sort();

  // Compose is a placement: what is running is what the view says, no more.
  const running = compose("ps", "--services", "--status", "running").split("\n").filter(Boolean).sort();
  const expected = [...bundleServices(view.cluster).values()].flat().sort();
  if (JSON.stringify(running) === JSON.stringify(expected)) say(`ok    running            ${running.length} services, the bundles placed compose`);
  else fail(`running services [${running.join(", ")}] are not the bundles placed compose [${expected.join(", ")}]`);
  if (view.skipped.length === 0) fail("the fixture has no bundle placed elsewhere, so NOT running one was not tried");
  for (const s of view.skipped) {
    if (running.includes(s.name) || services.includes(s.name)) fail(`"${s.name}" is a service, and ${s.reason}`);
    else say(`ok    not run            ${s.name}: ${s.reason}`);
  }

  // Each container is given what the file says, read as compose reads it,
  // run in this environment: the engine's record of the container is the
  // evidence. Without a `$` among the values, compose's interpolation would
  // not have been tried, so the fixture declares some and the run counts them.
  const meant = readCompose(readFileSync(file, "utf8"), { env: process.env }).services;
  let dollars = 0;
  for (const service of running) {
    const spec = meant[service];
    const { Config: given } = containerRecord(service);
    const problems = [];
    const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    if (spec.command && !same(given.Cmd, spec.command)) problems.push(`its command is ${JSON.stringify(given.Cmd)}, not ${JSON.stringify(spec.command)}`);
    if (spec.entrypoint && !same(given.Entrypoint, spec.entrypoint)) problems.push(`its entrypoint is ${JSON.stringify(given.Entrypoint)}, not ${JSON.stringify(spec.entrypoint)}`);
    for (const pair of spec.environment ?? []) {
      if (!(given.Env ?? []).includes(pair)) problems.push(`its environment has no ${JSON.stringify(pair)}`);
    }
    for (const label of spec.labels ?? []) {
      const key = label.slice(0, label.indexOf("="));
      const value = label.slice(key.length + 1);
      if (given.Labels?.[key] !== value) problems.push(`its label ${key} is ${JSON.stringify(given.Labels?.[key])}, not ${JSON.stringify(value)}`);
    }
    const values = [...(spec.command ?? []), ...(spec.entrypoint ?? []), ...(spec.environment ?? []), ...(spec.labels ?? [])];
    dollars += values.filter((v) => v.includes("$")).length;
    if (problems.length > 0) fail(`"${service}" is not given what the file says: ${problems.join("; ")}`);
    else say(`ok    given as written   ${service}: ${values.length} values`);
  }
  if (dollars === 0) fail("no value the file gives a container has a $ in it, so compose's interpolation was not tried");
  else say(`ok    as written         ${dollars} values with a $ in them, given as the file says`);

  // From here on, the cluster is the one compose runs.
  const cluster = view.cluster;
  const plan = socketPlan(cluster);

  // A listener binds a moment after its container starts. Wait for each from
  // inside its OWN container, which holds the directory whatever else is true.
  for (const { service, path } of plan.binds) {
    const deadline = Date.now() + 30_000;
    while (attempt(service, path) !== "connected:ok") {
      if (Date.now() > deadline) throw new Error(`"${service}" never served ${path}`);
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  // Every socket path a connection hands out, tried from EVERY service,
  // against what the graph says of that edge.
  const socketEdges = normalizeConnections(cluster.connections ?? []).map((c) => ({
    reach: connectionSocketExposure(c.from, c.name, plan),
    label: `connection ${c.name}`,
    edge: graph.edges.find((e) => e.from === c.from && e.name === c.name),
  })).filter(({ reach }) => reach);
  for (const { reach, label, edge } of socketEdges) {
    if (!edge) throw new Error(`the graph has no edge for ${label}`);
    for (const service of services) {
      if (reach.bound.includes(service)) continue;
      const got = attempt(service, reach.path);
      const line = `${service} → ${reach.path} (${label}): ${got}`;
      if (reach.callers.includes(service)) {
        if (got === "connected:ok") { declaredOk += 1; say(`ok    declared caller    ${line}`); }
        else fail(`a declared caller could not connect: ${line}`);
      } else if (edge.strength === "capability") {
        if (got === "refused:FileNotFoundError") { refusals += 1; say(`ok    refused, no path   ${line}`); }
        else fail(`the graph says "capability", and a service with no connection got "${got}": ${line}`);
      } else if (edge.why.includes(`"${service}"`)) {
        if (got === "connected:ok") { namedEntries += 1; say(`ok    open, as stated    ${line}`); }
        else fail(`the graph names "${service}" as able to open this socket, and it could not: ${line}`);
      } else if (got === "refused:FileNotFoundError") {
        say(`ok    refused, no path   ${line}`);
      } else {
        fail(`"${service}" opened a socket the graph does not say it can: ${line}`);
      }
    }
  }
  // ── Over HTTP ────────────────────────────────────────────────────────────
  // For each service a connection reaches over a network, a tenant's instance
  // among them: its callers get a page, and so does what it dials, on the
  // network the two share. No one else has a route, tried three ways: by the
  // target's name, by each address the target's container has, and through the
  // host's address at the published port. The last must fail for EVERYONE,
  // callers included: a port published on loopback is not reachable from a
  // container at all.
  const nets = networkPlan(cluster);
  const serviceMap = bundleServices(cluster);
  const hostsOf = new Map(services.map((service) => [service, hostAddresses(service)]));
  const carried = nets.edges.filter((e) => e.kind === "network");
  for (const target of new Set(carried.map((e) => e.service))) {
    const edges = carried.filter((e) => e.service === target);
    const port = edges[0].port;
    const allowed = new Set(edges.flatMap((e) => e.dialers));
    const dialled = new Set(carried.filter((e) => e.dialers.includes(target)).map((e) => e.service));
    const ips = Object.values(containerRecord(target).NetworkSettings.Networks).map((n) => n.IPAddress).filter(Boolean);
    if (ips.length === 0) throw new Error(`"${target}" has no address to try`);

    const deadline = Date.now() + 30_000;
    while (fetchFrom(target, `http://127.0.0.1:${port}/`) !== "http:200") {
      if (Date.now() > deadline) throw new Error(`"${target}" never served port ${port}`);
      await new Promise((r) => setTimeout(r, 250));
    }
    // On the host only if the bundle declares the port `edge`, at its host
    // port.
    const edge = edgePortsOf(cluster.bundles.find((b) => b.name === edges[0].to)).find((p) => p.port === port);
    const hostPort = edge?.hostPort ?? port;
    const fromHost = await fetch(`http://${PUBLISH_ADDRESS}:${hostPort}/`).then((r) => `http:${r.status}`, (e) => `refused:${e.cause?.code ?? e.name}`);
    if (edge) {
      published += 1;
      if (fromHost === "http:200") say(`ok    published (edge)   host → ${PUBLISH_ADDRESS}:${hostPort}: ${fromHost}`);
      else fail(`"${target}" declares port ${port} edge, published on ${hostPort}, and the host got "${fromHost}"`);
    } else {
      unpublished += 1;
      if (fromHost.startsWith("refused:")) say(`ok    not published      host → ${PUBLISH_ADDRESS}:${port}: ${fromHost}`);
      else fail(`"${target}" declares no edge port ${port}, and the host got "${fromHost}"`);
    }

    for (const service of services) {
      if (service === target) continue;
      const byName = fetchFrom(service, `http://${target}:${port}/`);
      const line = `${service} → http://${target}:${port} : ${byName}`;
      if (allowed.has(service)) {
        if (byName === "http:200") { declaredOk += 1; say(`ok    declared caller    ${line}`); }
        else fail(`a declared caller got no page: ${line}`);
      } else if (dialled.has(service)) {
        if (byName === "http:200") { bothWays += 1; say(`ok    open, both ways    ${line}`); }
        else fail(`the graph says a network joins "${target}" and "${service}" both ways, and "${service}" got no page: ${line}`);
      } else {
        const tries = [["by name", byName], ...ips.map((ip) => [`at ${ip}`, fetchFrom(service, `http://${ip}:${port}/`)])];
        for (const [how, got] of tries) {
          if (got.startsWith("refused:")) { refusals += 1; say(`ok    refused, no route  ${service} → ${target} ${how}: ${got}`); }
          else fail(`"${service}" has no connection to "${target}" and got "${got}" ${how}`);
        }
      }
      const viaHost = askHost(service, hostsOf.get(service).every, hostPort);
      const reached = viaHost.filter(([, answer]) => !answer.startsWith("refused:"));
      if (reached.length === 0) say(`ok    not via the host   ${service} → ${target}, at port ${hostPort} of the host's: ${answered(viaHost)}`);
      else fail(`"${service}" reached the published port of "${target}" through the host, at ${answered(reached)}`);
    }
  }
  // ── Root's rights ────────────────────────────────────────────────────────
  // The image starts each program as root. The one that needs root gives its
  // directory to user 1000, and goes on as that user.
  for (const b of cluster.bundles.filter((each) => each.kind.external)) {
    const kept = rightsOf(b, COMPOSE_ENV);
    const may = needsRoot(b) ? "done" : "refused";
    const want = JSON.stringify({ user: needsRoot(b) ? 1000 : 0, rights: kept.reduce((all, right) => all + 2 ** RIGHT[right], 0), gains: false, raw: "refused", chown: may, setuid: may });
    for (const service of serviceMap.get(b.name)) {
      if (needsRoot(b)) ofRoot += 1;
      else if (kept.length > 0) ofAPort += 1;
      else ofNone += 1;
      const got = JSON.stringify(JSON.parse(inside(service, RIGHTS)));
      if (got === want) say(`ok    root's rights      ${service} keeps ${kept.join(", ") || "none"}: ${got}`);
      else fail(`"${service}" may do ${got} as root, and cluster.toml gives it ${want}`);
    }
  }
  if (ofRoot === 0) fail("no bundle of the fixture needs root, so what one keeps was not tried");
  if (ofAPort === 0) fail("no bundle of the fixture listens below port 1024, so the right to was not tried");
  if (ofNone === 0) fail("every bundle of the fixture keeps some of root's rights, so none that keeps none was tried");
  // ── Hosts outside the cluster ────────────────────────────────────────────
  // Each container tries one, and comes out the way the graph says. It is the
  // registry the images came from, which this run has already reached. What is
  // kept in is kept by having no route, so the attempt ends at once, by that
  // error and no other. A container that gets out may need another try.
  const registry = [...images][0].split("/")[0];
  const { address: outsideAddress } = await lookup(registry, { family: 4 });
  for (const row of graph.outside) {
    for (const service of serviceMap.get(row.bundle)) {
      const kept = row.strength === "capability";
      if (kept) keptIn += 1;
      else if (row.declared) calledOut += 1;
      else notKept += 1;
      const want = kept ? "ENETUNREACH, not found" : "connected, found";
      const deadline = Date.now() + 30_000;
      let got = inside(service, LEAVE, registry, outsideAddress);
      while (!kept && got !== want && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 1000));
        got = inside(service, LEAVE, registry, outsideAddress);
      }
      const line = `${service} → ${registry} at ${outsideAddress}: ${got}`;
      if (got !== want) { fail(`${line}, and "${want}" is what the graph says of "${row.bundle}": ${row.why}`); continue; }
      say(`ok    ${(kept ? "kept in" : row.declared ? "calls out" : "not kept, as said").padEnd(18)} ${line}`);
      const { there, every } = hostsOf.get(service);
      if (!kept) {
        // The control: what the host serves is there to be reached.
        hostReached += askHost(service, there, host.port).filter(([, answer]) => answer === "http:200").length;
        continue;
      }
      if (every.length === 0) fail(`this machine and ${ENGINE} name no address of the host's for "${service}" to try`);
      const asked = askHost(service, every, host.port);
      const answers = (address) => PODMAN_AS_ROOT && there.includes(address);
      const otherwise = asked.filter(([address, answer]) => (answers(address) ? answer !== "http:200" : !answer.startsWith("refused:")));
      for (const [address, answer] of otherwise) fail(`"${service}" asked the host, at ${address}, for what it serves on every address, and got "${answer}". The graph says it is ${answers(address) ? "" : "not "}reached there`);
      const six = inside(service, IPV6).split(" ").filter((on) => on !== "" && !(ENGINE === "podman" && on.endsWith("(link)")));
      if (six.length > 0) fail(`"${service}" has an IPv6 address on ${six.join(" and ")}, and the file asks for none on an internal network`);
      if (otherwise.length + six.length === 0) say(`ok    the host, as said  ${service} → port ${host.port}: ${answered(asked)}`);
    }
  }
  if (AS_ROOT && hostReached === 0) fail("no container with a way out reached what the host serves on every address, so that none kept in does shows nothing");
  if (keptIn === 0) fail("the graph says of no bundle of the fixture that it is kept from hosts outside the cluster, so none was tried");
  if (calledOut === 0) fail("no bundle of the fixture declares that it calls hosts outside the cluster, so none was tried");
  if (notKept === 0) fail("the graph says of no bundle that declares no way out that it is not kept from one, so none was tried");
  // A connection's env row is the address: read the variable INSIDE the
  // container and fetch what it holds.
  let bound = 0;
  let named = 0;
  for (const b of cluster.bundles) {
    // A container's variables: a Worker inside another bundle's workerd has
    // no container, and a bundle that names a Worker has no variable for a
    // connection, since each row bound to one is a binding in its host's
    // workerd config (ADR-0075 §14).
    if (!b.kind.external) continue;
    for (const [service, row] of serviceMap.get(b.name).flatMap((name) => placedEnvRows(b).map((r) => [name, r]))) {
      const held = () => inside(service, `import os\nprint(os.environ.get(${JSON.stringify(row.name)}, ""))`);
      // A text that names a host and a port: this fixture's is a page's URL.
      if (connectionsNamedIn(row.value).length > 0) {
        named += 1;
        const got = fetchFrom(service, held());
        if (got === "http:200") say(`ok    address in a text  ${service} ${row.name} = ${held()}: ${got}`);
        else fail(`${service} tried the page its ${row.name} names (${held()}) and got "${got}"`);
      }
      if (!row.connection) continue;
      bound += 1;
      const value = held();
      const edge = connectionEdgeOf(b.name, row.connection, nets);
      const want = edge.address + (row.path ?? "");
      if (value !== want) { fail(`${service}'s ${row.name} is "${value}", and the connection's address is "${want}"`); continue; }
      // A socket's address is its path: connect there. Any other is a URL.
      const got = edge.kind === "socket" ? attempt(service, value) : fetchFrom(service, value);
      if (got === (edge.kind === "socket" ? "connected:ok" : "http:200")) say(`ok    bound address      ${service} ${row.name} = ${value}: ${got}`);
      else fail(`${service} tried its own ${row.name} (${value}) and got "${got}"`);
    }
  }
  if (bound === 0) fail("the fixture has no env row bound to a connection, so an address was not tried");
  if (named === 0) fail("the fixture has no env row whose text names where a connection is dialled, so one was not tried");
  if (socketEdges.length === 0) fail("the fixture has no connection to a port served on a unix socket, so one was not tried");
  if (carried.length === 0) fail("the fixture has no connection carried over a network, so HTTP was not tried");
  if (published === 0) fail("the fixture has no HTTP target with an edge port, so publishing was not tried");
  if (bothWays === 0) fail("no target the fixture reaches over a network dials another, so the way back was not tried");
  if (unpublished === 0) fail("the fixture has no HTTP target without an edge port, so NOT publishing was not tried");

  // The claim that matters most for tenants, stated on its own so that a
  // fixture without two tenants cannot pass it by having nothing to try.
  const tenantBinds = plan.binds.filter((b) => b.tenant !== "");
  if (tenantBinds.length < 2) fail("the fixture has fewer than two tenant instances, so tenants were not tried against each other");
  if (carried.filter((e) => e.service !== e.to).length < 2) fail("the fixture reaches fewer than two tenant instances over HTTP, so they were not tried against each other there");
  for (const mine of tenantBinds) {
    for (const theirs of tenantBinds) {
      if (mine === theirs) continue;
      const got = attempt(mine.service, theirs.path);
      if (got === "refused:FileNotFoundError") say(`ok    tenant kept out    ${mine.service} → ${theirs.path}: ${got}`);
      else fail(`tenant instance "${mine.service}" got "${got}" on another tenant's socket ${theirs.path}`);
    }
  }
  if (declaredOk === 0) fail("no declared caller was tried");
  if (refusals === 0) fail("no refusal was observed, so `capability` was not tested");
  if (namedEntries === 0) fail("no bundle the graph names as able to open a shared directory was tried, so `none` was not tested");
} catch (error) {
  fail(error.message);
  try { console.error(compose("ps", "--all")); console.error(compose("logs", "--tail", "40")); } catch { /* lint-allow-silent: diagnostics for a failure already reported */ }
} finally {
  host.child.kill();
  if (process.env.KEEP_CLUSTER === "1") say(`left up: ${[ENGINE, ...COMPOSE].join(" ")} -f ${file} down -v`);
  else compose("down", "--volumes", "--timeout", "1");
}
if (process.exitCode !== 1) {
  say(`passed: ${declaredOk} declared, ${refusals} refused, ${namedEntries} open as the graph states; of hosts outside, ` +
    `${keptIn} kept in, ${calledOut} calling out and ${notKept} not kept; of root's rights, ${ofNone} keep none, ` +
    `${ofRoot} those over its files and users and ${ofAPort} the one its port asks for`);
}
